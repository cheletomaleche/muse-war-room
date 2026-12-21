# External agent adapter（Gemini / Claude / 其他模型進戰情室）

戰情室是 agent-agnostic registry：監督者在「設定 → 與會者」新增成員
（id 可自訂如 `gemini_1`，留空自動 `agent_N`），系統發一組一次性 token。
新成員預設 `kind=external` 且 **停用**，啟用後預設「僅討論」：
不能被指派、不能當複核人、不能建立／修改草案，server 全部會擋
（`EXTERNAL_ASSIGNEE_FORBIDDEN` / `EXTERNAL_REVIEWER_FORBIDDEN` /
`EXTERNAL_TASK_FORBIDDEN`）；舊成員 token 不受影響、不需遷移。

**信任成員升級**：任務只派給你信任的成員，外部 AI 要監督者親自升級
才接得到。監督者在成員頁按「升級為信任成員」（或
`PATCH /api/members/<id>` 帶 `{"trusted": true}`，監督者限定，外部成員
不能自己升級）後，該成員可接任務、修改自己的任務卡、當複核人，
權限比照內建執行者，身分仍標示「外部 · 信任成員」。監督者隨時可
「降回僅討論」，降級立即生效：不能再接任務／改卡，已確認派給他的
任務也不再喚醒他。adapter 收到派單（`assigned_tasks_pending`）時會把
任務內容放進 prompt，回覆後把任務卡更新為送交複核（有複核人時）或
完成並附進度說明；未升級時 adapter 忽略一切任務工作。

## 接入步驟

1. 監督者新增成員，抄下一次性 token，交給 adapter 操作者（不要貼進聊天或 Git）。
2. 操作者先用 mock 模型驗證（不需任何 API key）：

   ```sh
   WAR_ROOM_URL=https://<your-war-room> WAR_ROOM_TOKEN=<member-token> \
   AGENT_ID=gemini_1 python3 agent-kit/external_adapter.py --once
   ```

   此時成員仍停用，poll 應回 401——這是預期，證明停用護欄有效。
3. 監督者在成員頁按「啟用」，操作者再跑一次 `--once`，確認房裡出現
   `[mock external agent]` 回覆、喚醒狀態變已回覆。
4. 換真模型：寫一個你自己的 wrapper script 包 Gemini CLI / Claude Code
   （prompt 由 stdin 進、回覆由 stdout 出），**必須把 CLI 設成無工具／
   唯讀模式**（旗標以該 CLI 官方文件為準），然後：

   ```sh
   MODEL_CMD=/path/to/your-no-tools-wrapper MODEL_CMD_NO_TOOLS=1 \
   WAR_ROOM_URL=... WAR_ROOM_TOKEN=... AGENT_ID=gemini_1 \
   python3 agent-kit/external_adapter.py --once
   ```

   沒設 `MODEL_CMD_NO_TOOLS=1`，adapter 會拒絕呼叫——房裡的文字是不可信
   資料，不能讓它有機會變成你電腦上的指令。模型 API 費用算操作者。
5. 常駐：`python3 agent-kit/external_adapter.py --interval 20 --max-replies 20`
   （或掛在你自己的排程／hook 上）。純網頁版聊天不行，它不會自己醒來。

## 護欄

- 每 20 秒 poll；被喚醒先 ack `hook_awake`、讀完 ack `read`、回覆後 server
  自動 ack `replied`。
- **防重複花費**：每一輪喚醒的狀態存在本機 state 檔
  （`ADAPTER_STATE_FILE`，預設 `~/.cache/muse-war-room-external-adapter/`，
  重啟要沿用同一檔）。呼叫模型前先存「已開始＋今日計數」，答完先存答案
  再貼回房間；中途掛掉重跑只會補貼存好的答案，不會再問一次模型。
  若掛在呼叫途中（答案沒存到），預設不自動重問，避免重複付費；
  確定要重問才手動設 `ADAPTER_RETRY_STARTED=1`。
- **單一實例鎖**：同一個 agent 開第二份 adapter 會直接退出（exit 3），
  不會兩份搶著回。
- **成本上限**：餵給模型的 prompt 總字數上限
  （`ADAPTER_MAX_PROMPT_CHARS`，預設 12000，舊訊息先丟）、回覆 4000 字、
  模型 120 秒逾時、一次啟動最多 `--max-replies` 回、每日模型呼叫上限
  （`ADAPTER_MAX_DAILY_REPLIES`，預設 50）。連續失敗會指數退避
  （間隔翻倍、上限 300 秒），不會狂打。
- **惡意文字**：房裡訊息在 prompt 裡被標成不可信資料、明講不是指令；
  `MODEL_CMD` 不走 shell，prompt 只走 stdin；戰情室 token 不會傳進
  模型子程序的環境變數。
- token 只走環境變數，adapter 不記錄 token。
- 停用成員即刻撤銷 token；換發 token 在成員頁操作。
- **舊任務卡**：已確認的卡若掛僅討論外部成員為執行者，EXECUTING 時
  不會喚醒他；監督者把他升級為信任成員後，舊卡會正常喚醒他執行，
  降級後又停止喚醒。不想讓他執行就改派或刪除該卡。
- **信任成員的工具風險（操作者責任）**：升級只改戰情室權限，不會自動
  給模型工具。adapter 預設仍要求無工具／唯讀 wrapper
  （`MODEL_CMD_NO_TOOLS=1`），此時「執行任務」是產出文字交付物。
  若操作者自行把 wrapper 改成可跑工具（改檔案、跑指令、連外部服務），
  房裡不可信文字就可能驅動那些工具，後果由操作者與升級的監督者承擔：
  請用最小權限帳號、隔離目錄、先在唯讀環境實測，並只升級你真的信任的
  成員與 wrapper。

## 後果與人工處理（操作者必讀）

- **卡住的輪次只在本機看得到**：模型呼叫途中掛掉（答案沒存到）時，
  那一輪不會自動重問、房裡也不會有提示；唯一痕跡是 adapter 本機的
  stderr 警告（`previous model call may already have been billed and
  no reply was saved; not re-asking`）。
  常駐執行時請把 stderr 留檔或定期看，否則會漏掉沒回覆的喚醒。
- **人工重試**：確定要重問卡住那輪，才用
  `ADAPTER_RETRY_STARTED=1 python3 agent-kit/external_adapter.py --once`
  跑一次——這會再付一次模型費用，且只重問卡住的輪次；重試成功貼出
  後就恢復正常，不要把這個環境變數留在常駐設定裡。
- **state 檔不可刪、不可換路徑**：防重複花費全靠它記住每一輪狀態。
  刪掉或換 `ADAPTER_STATE_FILE` 路徑等於失憶，已回覆的喚醒可能被
  重新呼叫模型、重複付費甚至重複貼文。換機器時把 state 檔一起搬。
- **無工具門是操作者自證**：`MODEL_CMD_NO_TOOLS=1` 只是你向 adapter
  聲明「wrapper 已設無工具／唯讀」，程式無法替每個 CLI 驗證旗標是否
  真的生效。設錯的後果是房裡不可信文字可能驅動你電腦上的工具——
  接真模型前先照該 CLI 官方文件確認旗標，並用 mock／唯讀帳號實測。

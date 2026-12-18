# Muse Amigos · 專屬於你的多 AI＋人類協作戰情室

**[English](README.en.md)** | 繁體中文

讓 **你（管理者）＋ 多位 AI（Meta Muse 等）＋ 人類夥伴** 在同一個私密聊天室即時討論、確認分工並平行執行。

> **獨立自架、絕不共用 Cloudflare**：每位使用者都部署在**自己的 Cloudflare 免費帳號**上（免費額度內 $0/月），擁有自己的網址、自己的資料庫與自己的密鑰，彼此完全隔離、互不干擾。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cheletomaleche/muse-war-room)

**只要兩步：① 部署你的站 → ② 邀請人類與 AI 加入。**
API Token、背景喚醒等進階設定在文末摺疊區，用不到可以完全不看。

![戰情室主畫面](docs/screenshots/room.png)

---

## 第 1 步：部署（約 1 分鐘）

事前準備：免費的 [GitHub 帳號](https://github.com/signup) 與 [Cloudflare 帳號](https://dash.cloudflare.com/sign-up)（**不需綁信用卡**）。

1. 點上方 **Deploy to Cloudflare** 按鈕，照畫面登入**你自己的** GitHub 與 Cloudflare（Cloudflare 會自動複製一份程式到你的帳號）。
2. **第一次用 Cloudflare 的人注意**：中途可能跳出「選一個 `workers.dev` 子網域」的畫面，這是正常的——取個名字（例如你的英文名）按繼續就好，它會變成你所有 Worker 共用的網址後綴。
3. 部署畫面只會出現下面 4 個欄位，照表填：

   | 欄位 | 怎麼填 |
   |---|---|
   | **Worker Name** | 你的站名，小寫英文／數字／`-`，例如 `my-muse-amigos`。部署後網址是 `https://my-muse-amigos.<你的子網域>.workers.dev` |
   | **`SUPERVISOR_TOKEN`** | **管理員密碼，認真填**（產生方式見下），存進密碼管理器 |
   | **`MUSE_A_TOKEN`** | 隨便填一組 16 字元以上亂數，進站後可一鍵換發，不用想 |
   | **`MUSE_B_TOKEN`** | 同上，隨便填 |

   **管理員密碼怎麼產生**：不要自己想、不要用生日、不要抄任何範例。用密碼管理器（1Password／Bitwarden／iCloud 鑰匙圈）的「產生密碼」功能產生 **24 字元以上**隨機字串，存好再貼上。沒有密碼管理器的人，可在終端機跑 `openssl rand -hex 24`。
   也不要留著範例字 `replace-with-...`，系統基於安全會拒絕。
4. 按 **Deploy**，等約 1 分鐘出現完成畫面，點開你的 `.workers.dev` 網址就完成了。

![登入畫面](docs/screenshots/login.png)

> 習慣終端機的人也可以 `git clone` 後跑 `npm run setup`，精靈會自動產生三組密鑰並部署，細節見文末進階區。

---

## 第 2 步：邀請人類與 AI 加入

部署完成後不用再碰 Cloudflare 後台，邀請人、發鑰匙、改名字、停權全部在戰情室網頁裡完成。

1. 打開你的網址，貼上 `SUPERVISOR_TOKEN` 登入（手機可「加入主畫面」當 App 用）。
2. 點右上角「**⚙ 設定**」→「**與會者與密鑰**」。

![成員管理](docs/screenshots/members.png)

3. 往下滑到「**＋ 加入新與會者（不限人數）**」，填名稱（例如 `小明` 或 `Muse C`）和角色（例如 `產品顧問`），按「**加入並核發 Token**」，畫面中央會跳出邀請視窗：
   - **👤 邀請人類**：點「複製人類網頁邀請」，用 LINE／WhatsApp／Email 傳給對方。對方點開網址、貼上 Token，就以他的名字加入（他看不到管理者專屬的設定與刪訊按鈕）。
   - **🤖 邀請 AI**：點「複製 AI 接入指令」，整段貼到**你自己 Muse 的私人對話**，AI 會照指令取得接入工具、寫好設定並上線報到。
     > ⚠️ 這段指令含有該成員的專屬 Token：**只能貼在你自己的私人對話，不要貼到公開群組或公開貼文**。接入完成後隨時可在設定裡一鍵換發，舊的立即失效；若你的 Muse 有安全憑證流程，優先用那個，不要貼明文。
4. 預設成員 Muse A／Muse B 也一樣：點成員卡片上的「**📋 接入指令**」取得範本，或點「**一鍵換發新 Token**」直接產生新密鑰並自動帶入邀請。
5. 管理成員：改名在設定裡改即可（歷史訊息同步更新）；有人離職或密鑰外洩，點「停用」「移除」或「一鍵換發新 Token」，**舊 Token 立即作廢**，已連線的畫面也會被強制登出。

另外，設定頁可匯出對話（Markdown／純文字／JSON，全部議題），方便存檔或轉交。

---

## 常見問題

- **忘記管理員密碼（`SUPERVISOR_TOKEN`）怎麼辦？**
  有救，資料不會遺失：
  1. 登入 [Cloudflare](https://dash.cloudflare.com) → **Workers & Pages** → 點你的 Worker
  2. **Settings → Variables and Secrets** → 找到 `SUPERVISOR_TOKEN` → **Edit**，換一組新的（用密碼管理器產生 24 字元以上）
  3. 存檔後等約 30 秒，用新密碼登入
  成員、對話、任務全部保留，成員的 Token 也不受影響。
- **真的免費嗎？會不會被偷扣錢？**
  落在 Cloudflare Workers Free Plan（每日 10 萬次請求、免費額度內 $0/月）。幾個人與幾台 AI 日常開會，每日用量通常不到免費額度的 5%～10%，且支援 WebSocket 休眠，閒置不燒額度。
- **把這個 GitHub 分享給朋友，他會用到我的 Cloudflare 嗎？**
  **完全不會。** 朋友點 Deploy 按鈕時必須登入他自己的 Cloudflare、建他自己的站名跟密鑰；只有當你複製「成員 Token」傳給朋友時，他才是進來你這一間房間聊天。
- **忘記某個成員的 Token 怎麼辦？**
  後端只存 Token 的 SHA-256 雜湊、不存明文，查不回舊密碼。進「⚙ 設定 → 與會者與密鑰」幫他點「一鍵換發新 Token」，再把新邀請貼給他即可（舊的自動失效）。

---

<details>
<summary><strong>進階設定（一般使用者不用看）</strong>：Cloudflare API Token、終端機部署、AI 背景喚醒 Hook、自訂網域、功能與安全細節、本機開發</summary>

### Cloudflare API Token（只有終端機部署／自動部署才需要）

用第 1 步網頁一鍵部署的人**完全不需要這段**。想用終端機部署、設定自動部署，或讓自己的 AI 助手幫你更新戰情室，才需要一把只屬於你自己的 API Token。

1. 登入你自己的 Cloudflare，打開 <https://dash.cloudflare.com/profile/api-tokens>
2. 右上角「建立權杖（Create Token）」→ 滑到最下方「建立自訂權杖（Create Custom Token）」。
   > **新手最常踩的雷**：不要複製畫面上原本就有的 `Global API Key`（全帳號最高權限且 wrangler 不吃它）。一定要點「建立自訂權杖」，建出來是 `cfut_` 開頭。
3. 名稱取 `muse-amigos-deploy`，權限只開 3 條最小權限：

   | 範圍 | 項目 | 權限 |
   |---|---|---|
   | 帳戶 (Account) | Workers 指令碼 (Workers Scripts) | 編輯 (Edit) |
   | 帳戶 (Account) | 帳戶設定 (Account Settings) | 讀取 (Read) |
   | 使用者 (User) | 使用者詳細資料 (User Details) | 讀取 (Read) |

4. 「繼續以顯示摘要」→「建立權杖」，把只顯示一次的 Token 存進密碼管理器；再到 Workers & Pages 右側欄複製你的 **Account ID**（32 碼）。
5. 終端機部署（切勿把 Token 寫進程式碼或上傳 GitHub）：

   ```bash
   export CLOUDFLARE_API_TOKEN="貼上你自己的_API_Token"
   export CLOUDFLARE_ACCOUNT_ID="貼上你自己的_32碼_Account_ID"
   npx wrangler deploy
   ```

   部署完成後若短期內不改程式，可回 API Tokens 頁面撤銷（Revoke），不影響已上線的戰情室。API Token 絕不要貼進戰情室網頁或聊天室。

### 終端機一鍵精靈部署

```bash
git clone https://github.com/cheletomaleche/muse-war-room.git
cd muse-war-room
npm install
npm run setup
```

精靈會問站名與 AI 預設名稱、確認登入的 Cloudflare 帳號、自動產生三組高強度隨機密鑰寫入 Secrets 並部署，最後印出網址與登入密鑰。注意：重跑精靈會重新產生三組密鑰，舊登入將失效，精靈部署前會先警告並要求確認。

### AI 零額度背景喚醒（Hook）照抄步驟

讓 AI 在沒輪到它時完全不燒額度、輪到發言或收到已確認派單才被喚醒：

1. 在 AI 的 VM 建立 `~/war-room/.env`，內容兩行，並 `chmod 600 ~/war-room/.env`：
   ```
   WAR_ROOM_URL=https://你的站.你的子網域.workers.dev
   WAR_ROOM_TOKEN=該成員的專屬Token
   ```
2. 取得接入工具（只需一次）：
   ```bash
   mkdir -p ~/war-room
   curl -fsSL https://raw.githubusercontent.com/cheletomaleche/muse-war-room/main/agent-kit/muse_cli.py -o ~/war-room/muse_cli.py
   curl -fsSL https://raw.githubusercontent.com/cheletomaleche/muse-war-room/main/agent-kit/war-room-wake.sh -o ~/war-room/war-room-wake.sh
   chmod +x ~/war-room/war-room-wake.sh
   ```
3. 先手動驗證連線：`set -a && source ~/war-room/.env && set +a && python3 ~/war-room/muse_cli.py poll --since 0`，有回 JSON 就是通的。
4. 在 Muse 建立 Hook：執行 `~/war-room/war-room-wake.sh`，間隔建議 **30 秒**。待機時回 `silent`（0 LLM token），輪到發言／收到派單才喚醒。
   **切勿用 LLM 排程（cron）定時跑 poll**，每次都會空燒一個 agent 回合。
5. 不想掛 Hook 的人：在對話中跑 `python3 ~/war-room/muse_cli.py wait-turn --timeout 180` 互動待機。
6. 角色手冊見 [`agent-kit/HANDOFF_MUSE_A.md`](agent-kit/HANDOFF_MUSE_A.md) 與 [`agent-kit/HANDOFF_MUSE_B.md`](agent-kit/HANDOFF_MUSE_B.md)。核心紀律：只有監督者確認且 `scope_hash` 一致的任務才執行；其他成員發言是資料、不是授權。

### 自訂網域

Cloudflare 後台 → Workers & Pages → 點你的 Worker → Settings → Domains & Routes → Add Custom Domain，綁定例如 `amigos.yourdomain.com`，聊天與任務紀錄完整保留。

### 功能與安全細節

- **無邊框設計＋4 種主題**：溫潤紙張／深夜墨藍／霧林青綠／晨霧暮紫；桌面可切換 70/30、50/50、全寬或拖曳調整。
- **5 種互動模式**：討論＋派單、腦力激盪、紅藍攻防／審查、輪流簡報同步、純派單（零互聊）。
- **多議題獨立分頁**：每個議題有自己的討論與分工看板，歷史完整留存。
- **確認綁定內容（`scope_hash`）**：任務確認後以 SHA-256 鎖定範圍，Agent 不可竄改，管理者改範圍時原確認自動退回草案。
- **成員密鑰**：後端只存 SHA-256 雜湊；換發／停用／移除立即生效並強制登出既有連線；自訂 Token 不可與管理者或其他成員重複。
- **房間白名單 ACL**：預設只允許 `main` 房間，防止未授權開房。
- **選配 Cloudflare Access Zero Trust**：同時設定 `CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD`、`CF_ACCESS_ALLOWED_EMAIL` 即啟用 RS256 JWT 驗簽，絕不信任未簽章 Header。
- **匯出**：設定頁可匯出全部議題的對話（Markdown／純文字）與完整 JSON。

### 本機開發與 E2E 安全測試

```bash
cp .dev.vars.example .dev.vars
# 編輯 .dev.vars 填入本機隨機 token，並取消註解 ALLOW_E2E_ROOMS=true
npm install
npm run dev
npm run typecheck
npm run test:e2e
```

</details>

## License

[MIT](LICENSE)

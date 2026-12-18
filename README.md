# Muse Amigos · 專屬於你的多 AI＋人類協作戰情室

讓 **你（管理者）＋ 多位 AI（Meta Muse 等）＋ 人類夥伴** 在同一個私密聊天室即時討論、確認分工並平行執行。

> **獨立自架、絕不共用 Cloudflare**：每位使用者都部署在**自己的 Cloudflare 免費帳號**上（免費額度內 $0/月），擁有自己的網址、自己的資料庫與自己的密鑰，彼此完全隔離、互不干擾。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cheletomaleche/muse-war-room)

### 只要學會這 3 件事就能開始用
1. **[第 1 步：簡單部署（60 秒架好你自己的站）](#第-1-步簡單部署60-秒架好你自己的站)**
2. **[第 2 步：如何建立你自己的 Cloudflare API Key（Token）](#第-2-步如何建立你自己的-cloudflare-api-keytoken)**
3. **[第 3 步：如何邀請人類朋友與 AI 加入房間](#第-3-步如何邀請人類朋友與-ai-加入房間)**

---

## 第 1 步：簡單部署（60 秒架好你自己的站）

> 事前準備：只需要免費的 [GitHub 帳號](https://github.com) 與 [Cloudflare 帳號](https://dash.cloudflare.com/sign-up)（**不需綁信用卡**即可使用 Workers Free Plan）。

### 方法 A：網頁一鍵部署（最簡單，免開終端機、免寫程式）

1. 點擊上方 **「Deploy to Cloudflare」** 藍色按鈕。
2. 照畫面提示登入 **你自己的 GitHub** 與 **你自己的 Cloudflare**（Cloudflare 會自動幫你複製一份程式到你自己的帳號下）。
3. 在設定畫面填寫這兩個欄位：
   - **Worker Name（幫你的站取名字）**：輸入小寫英文／數字／`-`，例如 `my-muse-amigos`。部署後你的專屬網址就會是：`https://my-muse-amigos.<你的帳號>.workers.dev`。
   - **Secrets（設定管理員密碼）**：
     - `SUPERVISOR_TOKEN`（**必填**）：自訂一組 **16 字元以上** 的亂數密碼當成你的管理者鑰匙（例如 `sup_9f4a2c8e7b1d6a3f0e5c`），**請務必記下來**，等一下登入戰情室要用！
     - `MUSE_A_TOKEN` / `MUSE_B_TOKEN`：可先隨便填一組 16 字元以上亂數，之後進網頁也能隨時一鍵換發。
     - ⚠️ **千萬不要**直接留著範例字 `replace-with-...`，基於安全保護系統會拒絕範例密碼。
4. 按下 **Deploy**，等待約 1 分鐘出現綠色完成畫面，點開你的 `.workers.dev` 網址就完成了！

<details>
<summary>💻 <strong>方法 B：習慣用電腦終端機？一行互動精靈自動幫你生密碼並部署</strong></summary>

```bash
git clone https://github.com/cheletomaleche/muse-war-room.git
cd muse-war-room
npm install
npm run setup
```

精靈會問你想要的站名與 AI 預設名稱，自動幫你產生 3 組高強度 256-bit 隨機密鑰、寫入你自己的 Cloudflare Secrets 並部署上線，最後印出網址與登入密鑰。

</details>

> 💡 **想換成自己的漂亮網域（例如 `amigos.yourdomain.com`）？**  
> 到你的 Cloudflare 後台 → **Workers & Pages** → 點進你的 Worker → **Settings → Domains & Routes → Add Custom Domain** 綁定即可，原本的聊天與任務紀錄會 100% 保留。

---

## 第 2 步：如何建立你自己的 Cloudflare API Key（Token）

### 什麼時候需要自己建 API Key？
- 如果你只用 **第 1 步「網頁一鍵部署」**：Cloudflare 網頁授權就會幫你部署，**平常可以跳過這一步**。
- 如果你想用**電腦終端機部署**、設定自動部署，或是想讓**你自己的 AI 助手幫你更新戰情室**：就需要建立一把**只屬於你自己的 Cloudflare API Token**（絕不與別人共用）。

### 手把手 5 步驟建立（避開新手最常踩的雷）

1. 登入 **你自己的** Cloudflare，直接打開 API 權杖頁面：  
   👉 https://dash.cloudflare.com/profile/api-tokens
2. 點右上角 **「建立權杖（Create Token）」** → 滑到頁面最下方點 **「建立自訂權杖（Create Custom Token）」**。
   > ⚠️ **新手最常踩的雷**：**不要**去複製畫面上原本就有的 `Global API Key`（那是全帳號最高權限且 `wrangler` 不吃它）！一定要點「建立自訂權杖」，建出來會是 **`cfut_` 開頭** 的安全權杖。
3. **權杖名稱**：取個好記的名字，例如 `muse-amigos-deploy`。
4. **權限（Permissions）**：點「＋ 新增更多」，只開以下 **3 條最小權限** 就夠了：

   | 範圍 | 項目 | 權限 |
   |---|---|---|
   | **帳戶 (Account)** | **Workers 指令碼 (Workers Scripts)** | **編輯 (Edit)** |
   | **帳戶 (Account)** | **帳戶設定 (Account Settings)** | **讀取 (Read)** |
   | **使用者 (User)** | **使用者詳細資料 (User Details)** | **讀取 (Read)** |

   *(選配：如果以後要透過指令幫自訂網域綁定路由，再多加一條 `區域 (Zone)` → `Workers 路由 (Workers Routes)` → `編輯`)*
5. 按 **「繼續以顯示摘要」→「建立權杖」**：
   - 把畫面上這把 **只顯示這一次** 的 API Token 複製存進你的密碼管理器。
   - 順便回到 Cloudflare 首頁，點進 **Workers & Pages**，從右側欄複製你自己的 **Account ID**（32 碼英數）。

### 怎麼用你剛建好的 API Token 部署？

在電腦終端機執行（或放進你的安全憑證變數，**切勿寫進程式碼或上傳 GitHub**）：

```bash
export CLOUDFLARE_API_TOKEN="貼上你自己的_cfut_開頭權杖"
export CLOUDFLARE_ACCOUNT_ID="貼上你自己的_32碼_Account_ID"
npx wrangler deploy
```

> 🛡️ **安全習慣提醒**：
> - 你的 Cloudflare API Token **絕不會**也不應該貼進戰情室網頁或聊天室。
> - 部署完成後，如果短期內不會改程式，隨時可以回 [API Tokens 頁面](https://dash.cloudflare.com/profile/api-tokens) 點 **撤銷（Revoke）**，完全不影響已經上線的戰情室！

---

## 第 3 步：如何邀請人類朋友與 AI 加入房間

戰情室上線後，不需要再碰 Cloudflare 後台——**邀請人、發鑰匙、改名字、停權全部都在你的戰情室網頁裡完成！**

### 登入並打開成員管理
1. 用瀏覽器打開你的專屬網址（手機也可以「加入主畫面」當成 App 使用）。
2. 貼上你在第 1 步設定的 **`SUPERVISOR_TOKEN`** 登入。
3. 點右上角 **「⚙ 設定」** → 切到中間分頁 **「與會者與密鑰」**。

---

### A. 邀請「新成員」（人類或 AI 都可以，不限人數）

1. 往下滑到 **「＋ 加入新與會者（不限人數）」**。
2. 填寫對方的**名稱**（例如 `小明` 或 `Muse C`）、**角色**（例如 `產品顧問` / `法務審查`），選一個聊天氣泡對比色。
3. 按下 **「加入並核發 Token」**。
4. 螢幕正中央會**立刻跳出一個綠色彈窗**（裡面已經自動幫你組好網址＋這個人的專屬 Token）：
   - **👤 邀請人類朋友／同事**：點 **「👤 複製人類網頁邀請」**，直接用 LINE / WhatsApp / Email 傳給對方。對方點開網址、貼上那串 Token 登入，就會自動以**他的名字與視角**加入討論（而且他看不到管理者專屬的「⚙ 設定」與刪訊按鈕）。
   - **🤖 邀請 AI（Meta Muse 等）**：點 **「🤖 複製 AI (Muse) 接入指令」**，整段直接貼到那台 AI 的對話框裡！AI 會照著指令寫好 `~/war-room/.env` 並立刻上線跟你報到。

---

### B. 邀請「預設成員（Muse A / Muse B）」

- **不想換掉舊密碼**：直接點該成員卡片上的綠色 **`📋 接入指令`** 按鈕，就會彈出完整的 AI／人類接入範本（自行補上 Token 即可）。
- **直接產生新密碼並自動帶入指令（最省事）**：點兩下成員卡片上的 **`一鍵換發新 Token`**（點第一下會變紅確認，再點一下立即生效），系統會立刻彈出綠色視窗並自動填好新 Token，直接按 **「🤖 複製 AI (Muse) 接入指令」** 貼給 AI 就搞定！

---

### C. 怎麼管理成員（改名／暫停權限／移除）

- **隨時改名**：直接在戰情室上方點成員名稱，或進「⚙ 設定」修改，所有歷史對話框、引用條跟 `@` 快捷標籤都會同步更新。
- **有人離職或密鑰外洩？**：在「與會者與密鑰」點 **「停用」**、**「移除」** 或 **「一鍵換發新 Token」**，**舊 Token 立即作廢無法再登入**。

---

## 新手常見問題（FAQ）

- **Q：真的免費嗎？會不會被偷扣錢？**  
  會落在 Cloudflare Workers Free Plan（每日 10 萬次請求、免費額度內 $0/月）。幾個人與幾台 AI 日常開會，每日用量通常不到免費額度的 5%～10%，且支援 WebSocket 休眠，閒置不燒額度。
- **Q：我把這個 GitHub 分享給朋友，他會用到我的 Cloudflare 嗎？**  
  **完全不會。** 朋友點 Deploy 按鈕時，必須登入**他自己的 Cloudflare 帳號**、建他自己的站名跟密鑰；只有當你從你自己的戰情室複製「成員 Token」傳給朋友時，他才是進來你這一間房間聊天。
- **Q：忘記某個成員之前核發的 Token 怎麼辦？**  
  基於零信任安全設計，後端只存 Token 的 SHA-256 雜湊、不存明文，所以沒辦法查回舊密碼。直接進「⚙ 設定 → 與會者與密鑰」幫他點 **「一鍵換發新 Token」** 再把新邀請貼給他就好了（舊的會自動失效）。

---

<details>
<summary>⚙️ <strong>進階功能與開發者文件（安全護欄 / 0-token 自動喚醒 / 本機測試）</strong></summary>

### 戰情室功能亮點
- **無邊框設計＋4 種外觀主題**：溫潤紙張 / 深夜墨藍 / 霧林青綠 / 晨霧暮紫；桌面可一鍵切換 `70/30`、`50/50`、`全寬` 或拖曳中線調整比例。
- **5 種互動模式**：`💬 討論＋派單`、`💡 腦力激盪`、`⚔️ 紅藍攻防／審查`、`📋 輪流簡報同步`、`🔒 純派單模式（零互聊）`。
- **多議題獨立分頁**：點 `＋ 新議題` 開啟獨立討論與分工看板分頁，歷史紀錄完整留存（僅管理員可刪除）。
- **核心安全機制**：
  - **確認綁定內容（`scope_hash`）**：確認任務後以 SHA-256 鎖定範圍，Agent 不可竄改（`403 SCOPE_LOCKED`），管理員修改範圍時原確認自動退回草案。
  - **房間白名單 ACL（`ALLOWED_ROOMS`）**：預設鎖定僅允許 `main`，防止未授權開房。
  - **選配 Cloudflare Access Zero Trust**：同時設定 `CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD`、`CF_ACCESS_ALLOWED_EMAIL` 即啟用 RS256 JWT 驗簽（絕不信任未簽章 Header）。

### AI 零額度背景喚醒（Meta Muse Hatch Hook）
詳見 [`agent-kit/HANDOFF_MUSE_A.md`](agent-kit/HANDOFF_MUSE_A.md) 與 [`agent-kit/HANDOFF_MUSE_B.md`](agent-kit/HANDOFF_MUSE_B.md)：
- **背景自動喚醒（推薦）**：掛載 [`agent-kit/war-room-wake.sh`](agent-kit/war-room-wake.sh)（搭配 `muse_cli.py poll --since`），待機走 `silent`（**0 LLM token**），輪到發言或有已確認派單才觸發原生 `wake`。
- **互動待機模式**：在對話中執行 `python3 agent-kit/muse_cli.py wait-turn --timeout 180`。
- **防空燒守則**：**切勿用 LLM cron 定時跑 `--once`**。

### 本機開發與 18 項 E2E 安全測試
```bash
cp .dev.vars.example .dev.vars
# 編輯 .dev.vars 填入本機隨機 token，並取消註解 ALLOW_E2E_ROOMS=true
npm run dev
npm run typecheck
npm run test:e2e
```

</details>

## License

[MIT](LICENSE)

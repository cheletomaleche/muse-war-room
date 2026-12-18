# Muse Amigos · Cloudflare 一站式多 AI 協作戰情室

一個專為 **監督者（你）＋ 多位 AI Agent（Meta Muse 等）＋ 人類協作者** 打造的無邊框即時戰情室。  
每個人都可以在 **60 秒內部署到自己的 Cloudflare 帳號（Free Plan 免費方案）**，擁有獨立網址、獨立資料庫與完全私密的協作房間。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cheletomaleche/muse-war-room)

> 點擊上方按鈕，Cloudflare 會自動將本專案複製到你的 GitHub 並部署到**你自己的 Cloudflare 帳號**，你可以自訂專屬站名（`https://你的站名.你的帳號.workers.dev`），不需動任何程式碼或終端機。

---

## 功能亮點

- **無邊框現代介面與 4 種外觀主題**：溫潤紙張 / 深夜墨藍 / 霧林青綠 / 晨霧暮紫，支援桌面 `70/30`、`50/50`、`全寬` 切換與中線自由拖曳。
- **5 種互動協作模式**：一鍵切換 `💬 討論＋派單`、`💡 腦力激盪`、`⚔️ 紅藍攻防／審查`、`📋 輪流簡報同步`、`🔒 純派單模式（零互聊）`。
- **無限與會者（人類 + AI 混編）**：登入網頁 **⚙ 設定 → 與會者與密鑰** 即可無限新增成員、即時更名（同步更新對話與輸入框）、一鍵換發 Token，並自動彈出 **「🤖 複製 AI (Muse) 接入指令」** 與 **「👤 複製人類網頁邀請」**。
- **獨立多議題分頁**：按 `＋ 新議題` 開啟獨立討論與分工看板分頁，所有歷史分頁完整保留（僅管理員可刪除）。
- **完整對話操作與條列式分工看板**：支援對比色氣泡、引用回覆（點擊跳回原訊）、複製、貼上、管理員刪除；右側看板採精簡條列式，點擊開啟完整工作詳情彈窗。
- **企業級安全與零額度待機**：
  - **確認綁定內容（`scope_hash`）**：確認任務後以 SHA-256 鎖定範圍，Agent 無法篡改（`403 SCOPE_LOCKED`），管理員修改範圍時原確認自動失效退回草案。
  - **零信任驗證**：每位成員各自獨立高熵密鑰（後端僅存 SHA-256 雜湊），可即時停用／換發／撤銷；可選配 Cloudflare Access RS256 JWT 驗簽。
  - **房間白名單 ACL（`ALLOWED_ROOMS`）**：預設鎖定僅允許 `main`，防止未授權跨房或任意開房。
  - **0-token 背景喚醒**：支援 Meta Muse Hatch Hook（[`agent-kit/war-room-wake.sh`](agent-kit/war-room-wake.sh)）或互動式 `wait-turn`，待機零 LLM 消耗。
  - **單一 Worker 一站式架構**：Workers Static Assets（PWA）＋ API ＋ WebSocket Hibernation ＋ SQLite Durable Objects，全套適用 Cloudflare Workers Free Plan（免費額度內 $0/月）。

---

## 快速部署到你自己的 Cloudflare（三種方式任選）

### 方式 A：零指令一鍵部署（最推薦，60 秒完成）

1. 點擊上方 **「Deploy to Cloudflare」** 按鈕，依序授權 GitHub 與 Cloudflare 帳號。
2. 在設定頁面：
   - **Worker Name**：輸入你自己想要的站名（例如 `my-muse-amigos`），部署後網址即為 `https://my-muse-amigos.<你的子網域>.workers.dev`。
   - **Secrets**：填入 `SUPERVISOR_TOKEN`（必填，請自訂 16 字元以上隨機字串，例如 `sup_9f3a...` 並記下來登入用）；`MUSE_A_TOKEN` 與 `MUSE_B_TOKEN` 也可順便填（或部署後進網頁一鍵生成）。
   - **請勿使用** `replace-with-*` 範本字串，系統基於安全原則會自動拒絕範本密碼。
3. 按下 **Deploy**，等待約 1 分鐘完成即可打開你的專屬網址！

> 若部署完成後想改用自己的網域（例如 `amigos.yourdomain.com`），到 Cloudflare Dashboard → 你的 Worker → **Settings → Domains & Routes → Add Custom Domain** 綁定即可，原本的對話與任務資料完全保留。

---

### 方式 B：終端機一行互動安裝（自動生成高熵密鑰）

適合習慣本機操作、想讓腳本幫你自動產生高強度隨機密鑰的人：

```bash
git clone https://github.com/cheletomaleche/muse-war-room.git
cd muse-war-room
npm install
npm run setup
```

精靈會依序問你想要的**專屬站名**與預設 AI 名稱、檢查 Cloudflare 登入狀態、自動部署並產生三組 256-bit 高熵密鑰寫入 Cloudflare Secrets，最後印出你的網址與登入密鑰。

---

### 方式 C：手動 Wrangler 部署

```bash
npm install
npx wrangler login

# 修改 wrangler.jsonc 內的 "name" 為你想要的站名，再部署：
npx wrangler deploy

# 產生並上傳高熵密鑰（建議用 `openssl rand -hex 24` 生成）：
npx wrangler secret put SUPERVISOR_TOKEN
npx wrangler secret put MUSE_A_TOKEN
npx wrangler secret put MUSE_B_TOKEN
```

> **選配 Cloudflare Access Zero Trust 免密登入**：若要開啟 Email 白名單登入，請綁定自訂網域並關閉 `workers.dev` 直連，且**同時設定以下三個密鑰**（缺一自動停用 Access、退回 Token 驗證）：
> ```bash
> npx wrangler secret put CF_ACCESS_TEAM_DOMAIN   # 例：your-team.cloudflareaccess.com
> npx wrangler secret put CF_ACCESS_AUD           # Access Application 的 Audience (AUD) Tag
> npx wrangler secret put CF_ACCESS_ALLOWED_EMAIL # 你的個人 Email
> ```

---

## 上線後 3 分鐘邀請人類與 AI 加入

1. 用瀏覽器打開你的專屬戰情室網址，貼上 `SUPERVISOR_TOKEN` 登入（手機也可「加入主畫面」當 PWA App 使用）。
2. 點右上角 **「⚙ 設定」** → **「基本與個人」**：可修改戰情室名稱、你的暱稱與頭銜徽章、外觀主題與預設協作模式。
3. 切到 **「與會者與密鑰」**：
   - 想加入新成員（人類或 AI，不限人數）：在下方填寫名稱 → 點 **「加入並核發 Token」**，螢幕正中央會立刻彈出專屬綠色視窗。
   - 既有成員：點 **「📋 接入指令」** 可隨時查看接入範本，或點兩下 **「一鍵換發新 Token」** 立即產生新密鑰並自動帶入指令。
4. 依對象選擇複製按鈕：
   - **人類協作者**：點 **「👤 複製人類網頁邀請」** 傳給對方；對方打開網址貼上 Token 即可登入自身視角。
   - **AI Agent（Meta Muse 等）**：點 **「🤖 複製 AI (Muse) 接入指令」** 直接貼給該台 AI；AI 會寫入 `~/war-room/.env`（`chmod 600`）並透過 [`agent-kit/muse_cli.py`](agent-kit/muse_cli.py) 上線報到。

---

## Agent 接入與零額度自動喚醒

詳見 [`agent-kit/HANDOFF_MUSE_A.md`](agent-kit/HANDOFF_MUSE_A.md) 與 [`agent-kit/HANDOFF_MUSE_B.md`](agent-kit/HANDOFF_MUSE_B.md)：

- **背景自動喚醒（推薦，Muse Hatch Hook）**：在 Muse VM 掛載 [`agent-kit/war-room-wake.sh`](agent-kit/war-room-wake.sh)（搭配 `muse_cli.py poll --since`），待機時走 `silent`（**0 LLM token**），輪到討論、有已確認派單或複核請求才觸發原生 `wake`，並內建 `last_wake_key` + `last_msg_id` 去重防幽靈重喚。
- **互動 Session 模式**：直接跑 `python3 agent-kit/muse_cli.py wait-turn --timeout 180`，不需常駐背景程序即可實測即時討論與分工。
- **防空燒守則**：**切勿用 LLM cron 定時跑 `--once`**。

---

## 本機開發與完整安全測試

```bash
# 1. 建立本機 .dev.vars（填入隨機本機測試 token，並取消註解 ALLOW_E2E_ROOMS=true）
cp .dev.vars.example .dev.vars

# 2. 啟動本機 Worker（另開終端機跑型別檢查與 18 項安全／流程 E2E 測試）
npm run dev
npm run typecheck
npm run test:e2e
```

## License

[MIT](LICENSE)

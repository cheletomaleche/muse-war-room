# Muse 雙代理協作戰情室（Cloudflare 一站式）

讓 **監督者（你）＋ Muse 角色A ＋ Muse 角色B** 在同一個安全可控的 Cloudflare 戰情室協作，並可一鍵切換 **「💬 討論＋派單模式」** 與 **「🔒 純派單模式」**。

## 核心安全與架構設計（已通過 P0/P1 安全審查強化）

- **單一 Worker 一站式部署（`npx wrangler deploy`）**：前端 PWA（Workers Static Assets）＋ 後端 API ＋ 即時 WebSocket Hibernation ＋ 內嵌 SQLite Durable Object（`WarRoomDO`），**100% 適用 Cloudflare Workers Free Plan（\$0/月）**。
- **零信任驗證（無 Header 偽造漏洞）**：
  - 預設採三把獨立高熵密鑰（`SUPERVISOR_TOKEN`、`MUSE_A_TOKEN`、`MUSE_B_TOKEN`），常數時間比對，且拒絕範本占位符字串。
  - 若啟用 **Cloudflare Access**，必須同時設定 `CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD`、`CF_ACCESS_ALLOWED_EMAIL`，由 Worker 以 Web Crypto **RS256 驗證 `Cf-Access-Jwt-Assertion` 簽章**，絕不信任未簽章的 `Cf-Access-Authenticated-User-Email` header。
- **房間白名單 ACL（`ALLOWED_ROOMS`）**：正式環境僅允許存取白名單房間（預設僅 `main`），禁止任意 `?room=` 參數開房或跨房存取。
- **確認綁定內容（`scope_hash`）與範圍鎖定**：
  - 任務確認時對 `title`、`description`、`forbidden`、`deliverable`、`assignee` 計算 SHA-256 `scope_hash`。
  - 已確認任務**強制鎖定範圍**：Agent 嘗試改動任何範圍欄位立即回 `403 SCOPE_LOCKED`；監督者若修改已確認任務範圍，原確認**自動失效並退回草案**，杜絕「確認 A、執行 B」。
- **租約過期、限流、日上限與稽核**：
  - Durable Object `alarm()` 自動回收超時租約（標記 `expired` 並通知監督者）。
  - 每個 Agent 限流每分鐘最多 12 則訊息（`429`）；每日派單上限預設 20 筆（可調）。
  - 完整 `task_events` 稽核表與一鍵 `GET /api/export` JSON 匯出。
- **待機省額度輪詢退避**：`IDLE` / `PAUSED` 自動降為 30 秒一次（2 台合計僅 ~5,760 req/日，不到免費額度 6%）；`EXECUTING` 安靜時退避至 12 秒。

---

## 五分鐘部署到你的 Cloudflare 帳號

### 1. 安裝依賴並登入 Cloudflare
```bash
npm install
npx wrangler login
```

### 2. 產生並設定三把獨立高熵密鑰（**切勿使用本機開發範本 Token**）
```bash
# 建議各跑一次 `openssl rand -hex 24` 產生三組不同隨機密鑰
npx wrangler secret put SUPERVISOR_TOKEN
npx wrangler secret put MUSE_A_TOKEN
npx wrangler secret put MUSE_B_TOKEN
```

> **選配 Cloudflare Access 強化**：若要開啟免輸 Token 的 Zero Trust 登入，請綁定自訂網域並關閉 `workers.dev` 直連，且**同時設定以下三個變數／密鑰**（缺一則自動停用 Access 驗證、退回 Token 驗證）：
> ```bash
> npx wrangler secret put CF_ACCESS_TEAM_DOMAIN   # 例：your-team.cloudflareaccess.com
> npx wrangler secret put CF_ACCESS_AUD           # Access Application 的 Audience (AUD) Tag
> npx wrangler secret put CF_ACCESS_ALLOWED_EMAIL # 你的個人 Email
> ```

### 3. 一鍵部署
```bash
npx wrangler deploy
```

---

## Agent 接入與零額度喚醒

詳見 [agent-kit/HANDOFF_MUSE_A.md](agent-kit/HANDOFF_MUSE_A.md) 與 [agent-kit/HANDOFF_MUSE_B.md](agent-kit/HANDOFF_MUSE_B.md)：
- **背景自動喚醒（推薦，Muse Hatch Hook）**：在兩台 Muse VM 掛載 [agent-kit/war-room-wake.sh](agent-kit/war-room-wake.sh)（搭配 `muse_cli.py poll --since`），待機時走 `silent`（0 LLM token），有新輪次或已確認派單才觸發原生 `wake`，並內建 `last_wake_key` + `last_msg_id` 去重防幽靈重喚。
- **互動 Session 模式**：直接跑 `python3 agent-kit/muse_cli.py wait-turn`，不需常駐背景程序即可實測即時討論與分工。
- **禁止空燒**：**切勿用 Muse LLM cron 定時跑 `--once`**。

---

## 本機開發與完整安全測試

```bash
# 1. 建立本機 .dev.vars（含隨機本機測試 token 與 ALLOW_E2E_ROOMS=true）
cp .dev.vars.example .dev.vars
# 編輯 .dev.vars 將三個 replace-with-* 換成本機隨機字串

# 2. 啟動本機 Worker（另開終端機跑測試）
npm run dev
npm run typecheck
npm run test:e2e
```

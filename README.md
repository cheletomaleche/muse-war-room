# Muse 雙代理協作戰情室（Cloudflare 一站式）

讓 **監督者（你）＋ Muse A ＋ Muse B** 同時待在同一個即時聊天室裡討論、調整分工草案、由你拍板確認後再平行執行的 **Cloudflare Workers 一站式應用**。

## 為什麼是「Cloudflare 一站式」？

- **單一部署（`npx wrangler deploy`）**：前端戰情室網頁（Workers Static Assets）＋ 後端 API ＋ 即時 WebSocket ＋ 嵌入式 SQLite 狀態機（SQLite-backed Durable Object）全部包在同一個 Worker 裡。
- **100% 適用 Cloudflare Workers Free Plan**：不需要額外開 Pages、D1、Redis 或任何第三方閉源中繼服務。
- **WebSocket Hibernation**：瀏覽器開著掛機幾乎不消耗 Durable Object 運算時間。
- **嚴格身分隔離與防暴走煞車**：
  - 三把獨立 Token（`SUPERVISOR_TOKEN`、`MUSE_A_TOKEN`、`MUSE_B_TOKEN`），AI 永遠無法冒充監督者或自行確認任務。
  - 內建單輪討論上限（預設 6 輪自動停下等監督者拍板）、`pass` 靜默讓位、一鍵 **⏸ 緊急暫停**。
  - 兩台 Muse 透過 VM 輕量輪詢腳本（`agent-kit/muse_watcher.py`）監聽，**待機 0 token**，且不走會每句跳 `Ask` 審批卡的 Connector，讓外部高風險連接器繼續維持原生審批。

---

## 目錄結構

```text
muse-war-room/
├── wrangler.jsonc              # Workers Static Assets + SQLite Durable Object 設定
├── src/
│   ├── index.ts                # Worker 入口、Token / CF Access 驗證與路由
│   ├── war-room.ts             # WarRoomDO：SQLite、WebSocket Hibernation、監督者狀態機
│   └── types.ts                # 共用型別定義
├── public/
│   ├── index.html              # 監督者戰情室介面（支援 PWA 加入手機主畫面）
│   ├── styles.css              # Warm Architectural Paper 設計系統
│   ├── app.js                  # 即時 WebSocket、分工看板、@指派與一鍵確認
│   └── manifest.json           # PWA 設定
├── agent-kit/
│   ├── muse_watcher.py         # 放進 Muse Secure VM 的零額度輪詢監聽腳本（純 stdlib）
│   ├── muse_cli.py             # 給 Muse 呼叫的輕量 CLI（send / pass / propose-task / update-task）
│   ├── HANDOFF_MUSE_A.md       # 直接交給 Muse A 的接入與紀律手冊
│   └── HANDOFF_MUSE_B.md       # 直接交給 Muse B 的接入與紀律手冊
└── tests/
    └── e2e.mjs                 # 端對端整合測試（含身分權限與全流程驗證）
```

---

## 五分鐘部署到你的 Cloudflare 帳號

### 1. 安裝依賴並登入 Cloudflare
```bash
npm install
npx wrangler login
```

### 2. 設定三把獨立密鑰（建議用高熵隨機字串）
```bash
# 可先用 openssl rand -hex 24 產生三組不同密碼
npx wrangler secret put SUPERVISOR_TOKEN
npx wrangler secret put MUSE_A_TOKEN
npx wrangler secret put MUSE_B_TOKEN
```

> **選配加強（推薦）**：如果你有綁自訂網域在 Cloudflare，可以在 Zero Trust → Access 建立一條只允許你本人 Email 登入的 Application 保護這個 Worker，並執行 `npx wrangler secret put CF_ACCESS_ALLOWED_EMAIL`，之後瀏覽器打開就會自動以監督者身分免輸 Token 登入（API 路徑 `/api/poll`、`/api/messages`、`/api/tasks`、`/api/agent/state` 在 Access 設 Bypass，改由各自的 Bearer Token 驗證）。

### 3. 一鍵部署
```bash
npx wrangler deploy
```

部署完成後，你會拿到類似 `https://muse-war-room.<your-subdomain>.workers.dev` 的網址：
1. 用手機或電腦打開網址 → 輸入 `SUPERVISOR_TOKEN` 進入戰情室（手機可「加到主畫面」當 App 用）。
2. 把 `agent-kit/muse_watcher.py`、`agent-kit/muse_cli.py` 與對應的 `HANDOFF_MUSE_A.md` / `HANDOFF_MUSE_B.md` 分別交給你的兩台 Muse 設定即可！

---

## 本機開發與模擬雙 Muse 試跑

```bash
# 1. 複製本機環境變數範本（如尚未建立 .dev.vars）
cp .dev.vars.example .dev.vars

# 2. 啟動本機 Cloudflare Worker（含本機 SQLite Durable Object）
npm run dev

# 3. 另開兩個終端機，啟動模擬版 Muse A 與 Muse B 體驗即時互聊與分工！
WAR_ROOM_URL=http://localhost:8787 WAR_ROOM_TOKEN=dev-muse-a-local-2026 \
  python3 agent-kit/muse_watcher.py --state-file /tmp/sim_a.json --simulate

WAR_ROOM_URL=http://localhost:8787 WAR_ROOM_TOKEN=dev-muse-b-local-2026 \
  python3 agent-kit/muse_watcher.py --state-file /tmp/sim_b.json --simulate
```

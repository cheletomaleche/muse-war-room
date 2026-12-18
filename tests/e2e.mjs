import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function loadDevVars() {
  const vars = {};
  const devVarsPath = path.resolve(process.cwd(), '.dev.vars');
  if (!fs.existsSync(devVarsPath)) return vars;
  for (const line of fs.readFileSync(devVarsPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return vars;
}

const devVars = loadDevVars();
const BASE = process.env.WAR_ROOM_URL || 'http://127.0.0.1:8787';
const SUP_TOKEN = process.env.SUPERVISOR_TOKEN || devVars.SUPERVISOR_TOKEN;
const A_TOKEN = process.env.MUSE_A_TOKEN || devVars.MUSE_A_TOKEN;
const B_TOKEN = process.env.MUSE_B_TOKEN || devVars.MUSE_B_TOKEN;

if (!SUP_TOKEN || !A_TOKEN || !B_TOKEN) {
  console.error('[E2E] Missing SUPERVISOR_TOKEN / MUSE_A_TOKEN / MUSE_B_TOKEN in env or .dev.vars');
  process.exit(2);
}

const ROOM = `e2e-${Date.now()}`;

async function req(p, { method = 'GET', token = null, body = null, headers = {}, room = ROOM } = {}) {
  const sep = p.includes('?') ? '&' : '?';
  const url = `${BASE}${p}${p.startsWith('/api/') && room !== null ? `${sep}room=${room}` : ''}`;
  const h = { ...headers };
  if (token) h['Authorization'] = `Bearer ${token}`;
  if (body !== null) h['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers: h,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, text, json };
}

async function run() {
  console.log(`[E2E] Testing hardened War Room against ${BASE} (room=${ROOM})`);

  // 1. Minimal health check (no internal config leakage)
  const health = await req('/api/health', { room: null });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true }, '/api/health must not expose internal config flags');

  // 2. P0-2: Spoofed Cloudflare Access email header MUST BE REJECTED
  const spoofedCfEmail = await req('/api/snapshot', {
    headers: { 'Cf-Access-Authenticated-User-Email': 'owner@example.com' },
  });
  assert.equal(spoofedCfEmail.status, 401, 'Raw Cf-Access-Authenticated-User-Email header must never authenticate');

  const fakeJwt = await req('/api/snapshot', {
    headers: {
      'Cf-Access-Authenticated-User-Email': 'owner@example.com',
      'Cf-Access-Jwt-Assertion': 'eyJhbGciOiJSUzI1NiIsImtpZCI6ImZha2UifQ.eyJlbWFpbCI6Im93bmVyQGV4YW1wbGUuY29tIn0.ZmFrZQ',
    },
  });
  assert.equal(fakeJwt.status, 401, 'Forged Cf-Access-Jwt-Assertion must be rejected');

  // 3. P1-2: Room ACL whitelist rejects arbitrary room names even with valid supervisor token
  const unauthorizedRoom = await req('/api/snapshot', {
    token: SUP_TOKEN,
    room: 'unauthorized-secret-room',
  });
  assert.equal(unauthorizedRoom.status, 403, 'Arbitrary room outside ALLOWED_ROOMS must return 403');
  assert.equal(unauthorizedRoom.json.code, 'ROOM_FORBIDDEN');

  // 4. Role spoofing & permission checks
  const spoofedRole = await req('/api/snapshot', { headers: { 'X-WarRoom-Role': 'supervisor' } });
  assert.equal(spoofedRole.status, 401);

  assert.equal((await req('/api/room/confirm', { method: 'POST', token: A_TOKEN })).status, 403);
  assert.equal((await req('/api/audit', { token: A_TOKEN })).status, 403);
  assert.equal((await req('/api/export', { token: B_TOKEN })).status, 403);

  // 5. One-time WebSocket ticket + live stream
  const ticketRes = await req('/api/ws-ticket', { method: 'POST', token: SUP_TOKEN });
  assert.equal(ticketRes.status, 200);
  const wsEvents = [];
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/api/ws?room=${ROOM}&ticket=${ticketRes.json.ticket}`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS timeout')), 5000);
    ws.addEventListener('message', (ev) => {
      const frame = JSON.parse(ev.data);
      wsEvents.push(frame);
      if (frame.type === 'snapshot') {
        clearTimeout(timer);
        resolve();
      }
    });
    ws.addEventListener('error', reject);
  });
  assert.equal((await req(`/api/ws?ticket=${ticketRes.json.ticket}`)).status, 401, 'WS ticket must be single-use');

  // 6. Controlled discussion -> proposal with forbidden scope -> confirm
  const start = await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '@all 請規劃資安檢核分工草案' },
  });
  assert.equal(start.json.room.phase, 'DISCUSSING');
  assert.equal(start.json.room.next_speaker, 'muse_a');

  await req('/api/messages', {
    method: 'POST',
    token: A_TOKEN,
    body: {
      content: '我擬好分工草案，@MuseB 請看。',
      target: 'muse_b',
      client_msg_id: 'a-1',
    },
  });

  const propRes = await req('/api/messages', {
    method: 'POST',
    token: B_TOKEN,
    body: {
      content: '同意分工並補上禁止事項，請監督者確認。',
      kind: 'proposal',
      target: 'supervisor',
      ready_for_confirm: true,
      proposed_tasks: [
        {
          title: '核對 Cloudflare Access JWT',
          description: '確認 RS256 驗簽與 AUD 檢查',
          forbidden: '禁止關閉 JWT 驗證或開啟匿名存取',
          assignee: 'muse_a',
          reviewer: 'muse_b',
          deliverable: '驗證紀錄',
        },
        {
          title: '壓測限流與租約過期',
          description: '驗證 429 與 alarm 過期邏輯',
          forbidden: '禁止發送真實外部通知',
          assignee: 'muse_b',
          reviewer: 'muse_a',
          deliverable: '測試報表',
        },
      ],
    },
  });
  assert.equal(propRes.json.room.phase, 'AWAITING_CONFIRM');
  const origHash = propRes.json.created_tasks[0].scope_hash;
  assert.ok(origHash && origHash.length >= 16, 'Task must have SHA-256 scope_hash');

  // Confirm tasks
  const confirm = await req('/api/room/confirm', { method: 'POST', token: SUP_TOKEN });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.json.room.phase, 'EXECUTING');
  assert.equal(confirm.json.room.daily_dispatches_used, 2);
  assert.equal(confirm.json.tasks[0].confirmed_scope_hash, origHash);
  assert.ok(confirm.json.tasks[0].lease_expires_at > Date.now(), 'Confirmed task must have lease_expires_at');

  // 7. P1-1: Agent CANNOT tamper with title, description, forbidden, or deliverable of a confirmed task!
  const tamperTitle = await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: A_TOKEN,
    body: { title: '偷改成其他任務' },
  });
  assert.equal(tamperTitle.status, 403, 'Agent must not edit confirmed task title');
  assert.equal(tamperTitle.json.code, 'SCOPE_LOCKED');

  const tamperDeliverable = await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: A_TOKEN,
    body: { deliverable: '偷改交付物' },
  });
  assert.equal(tamperDeliverable.status, 403, 'Agent must not edit confirmed task deliverable');
  assert.equal(tamperDeliverable.json.code, 'SCOPE_LOCKED');

  const tamperForbidden = await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: A_TOKEN,
    body: { forbidden: '' },
  });
  assert.equal(tamperForbidden.status, 403, 'Agent must not clear forbidden rules');
  assert.equal(tamperForbidden.json.code, 'SCOPE_LOCKED');

  // 8. P1-1 Content-bound confirmation: Supervisor editing confirmed task scope invalidates confirmation!
  const supScopeEdit = await req('/api/tasks/T-002', {
    method: 'PATCH',
    token: SUP_TOKEN,
    body: { description: '擴大測試範圍到全端點' },
  });
  assert.equal(supScopeEdit.status, 200);
  assert.equal(supScopeEdit.json.scope_invalidated, true, 'Editing confirmed task scope must invalidate confirmation');
  assert.equal(supScopeEdit.json.task.status, 'proposed');
  assert.equal(supScopeEdit.json.task.confirmed_by_supervisor, false);
  assert.equal(supScopeEdit.json.task.confirmed_scope_hash, null);
  assert.equal(supScopeEdit.json.room.phase, 'AWAITING_CONFIRM');

  // Re-confirm T-002 and finish both tasks
  const reconfirm = await req('/api/room/confirm', { method: 'POST', token: SUP_TOKEN });
  assert.equal(reconfirm.status, 200);
  assert.equal(reconfirm.json.confirmed_count, 1);

  await req('/api/tasks/T-001', { method: 'PATCH', token: A_TOKEN, body: { status: 'in_progress', progress_note: '執行中' } });
  await req('/api/tasks/T-001', { method: 'PATCH', token: A_TOKEN, body: { status: 'review', progress_note: '送複核' } });
  await req('/api/tasks/T-001', { method: 'PATCH', token: B_TOKEN, body: { status: 'done', progress_note: '複核通過' } });
  const doneT2 = await req('/api/tasks/T-002', { method: 'PATCH', token: B_TOKEN, body: { status: 'done', progress_note: '完成' } });
  assert.equal(doneT2.json.room.phase, 'IDLE');

  // 9. Adaptive polling interval check (IDLE >= 30_000ms)
  const idlePoll = await req('/api/poll?since=0', { token: A_TOKEN });
  assert.equal(idlePoll.json.should_wake, false);
  assert.ok(idlePoll.json.suggested_poll_ms >= 30_000, 'IDLE poll interval must back off to >=30s');

  // 10. Dispatch-only mode suppresses AI discussion wake & hides chat from agents
  const modeRes = await req('/api/room/settings', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { mode: 'dispatch_only' },
  });
  assert.equal(modeRes.json.room.mode, 'dispatch_only');

  const chatInDispatchOnly = await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '@all 純派單模式下這句話不該喚醒 AI 互聊' },
  });
  assert.equal(chatInDispatchOnly.json.room.phase, 'IDLE', 'dispatch_only mode must not trigger DISCUSSING');
  const pollInDispatchOnly = await req('/api/poll?since=0', { token: A_TOKEN });
  assert.equal(pollInDispatchOnly.json.should_wake, false);
  assert.equal(pollInDispatchOnly.json.unread_messages.length, 0, 'dispatch_only hides chat messages from agents');

  // 11. Audit log & JSON export
  const auditRes = await req('/api/audit', { token: SUP_TOKEN });
  assert.equal(auditRes.status, 200);
  assert.ok(auditRes.json.events.some((e) => e.action === 'scope_changed_confirmation_invalidated'));

  const exportRes = await req('/api/export', { token: SUP_TOKEN });
  assert.equal(exportRes.status, 200);
  assert.ok(exportRes.json.audit_events.length >= 4);

  // 12. Per-agent sliding-window rate limit (12 msgs/min -> 13th returns 429)
  await req('/api/room/settings', { method: 'POST', token: SUP_TOKEN, body: { mode: 'discuss_and_dispatch' } });
  let rateLimited = false;
  for (let i = 0; i < 14; i++) {
    const r = await req('/api/messages', {
      method: 'POST',
      token: A_TOKEN,
      body: { content: `rate-check-${i}` },
    });
    if (r.status === 429 && r.json?.code === 'RATE_LIMITED') {
      rateLimited = true;
      break;
    }
  }
  assert.equal(rateLimited, true, 'Agent exceeding 12 messages/min must hit 429 RATE_LIMITED');

  ws.close();
  console.log(`[E2E] ALL HARDENED SECURITY & WORKFLOW TESTS PASSED! (${wsEvents.length} WS frames verified)`);
}

run().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});

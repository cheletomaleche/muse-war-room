import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
  return { status: res.status, text, json, headers: res.headers };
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
  // Audit is public read-only for every member; no write route exists.
  assert.equal((await req('/api/audit', { token: A_TOKEN })).status, 200, 'audit public read-only');
  assert.equal(
    (await req('/api/audit', { method: 'POST', token: A_TOKEN, body: { action: 'forged' } })).status,
    404, 'audit cannot be written through the API'
  );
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

  // 13. Supervisor custom nickname + title badge & message quote + delete
  const supProfile = await req('/api/room/settings', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { supervisor_name: '阿明', supervisor_title: '管理員' },
  });
  assert.equal(supProfile.status, 200);
  assert.equal(supProfile.json.room.supervisor_name, '阿明');
  assert.equal(supProfile.json.room.supervisor_title, '管理員');

  const origMsg = await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '這是原始指令，請引用這一段核對' },
  });
  assert.equal(origMsg.json.message.sender_name, '阿明');

  const quotedMsg = await req('/api/messages', {
    method: 'POST',
    token: B_TOKEN,
    body: { content: '收到，已引用原指令', reply_to_id: origMsg.json.message.id },
  });
  assert.equal(quotedMsg.status, 200);
  assert.equal(quotedMsg.json.message.meta.reply_to_id, origMsg.json.message.id);
  assert.equal(quotedMsg.json.message.meta.reply_to_sender, '阿明');

  // Agent cannot delete messages (403); Supervisor can delete cleanly
  const agentDelMsg = await req(`/api/messages/${quotedMsg.json.message.id}`, {
    method: 'DELETE',
    token: B_TOKEN,
  });
  assert.equal(agentDelMsg.status, 403);
  const supDelMsg = await req(`/api/messages/${quotedMsg.json.message.id}`, {
    method: 'DELETE',
    token: SUP_TOKEN,
  });
  assert.equal(supDelMsg.status, 200);

  // 14. Multi-topic tabs: independent isolated pages until Supervisor deletes
  const defaultTopicId = supProfile.json.room.active_topic_id;
  const newTopic = await req('/api/topics', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { title: '第二議題獨立頁' },
  });
  assert.equal(newTopic.status, 201);
  const topic2Id = newTopic.json.topic_id;
  assert.notEqual(topic2Id, defaultTopicId);
  assert.equal(newTopic.json.tasks.length, 0, 'New topic must start with clean empty task board');

  // Old topic messages & tasks must remain intact!
  const oldSnap = await req(`/api/snapshot?topic=${defaultTopicId}`, { token: SUP_TOKEN });
  assert.ok(oldSnap.json.tasks.length >= 2, 'Old topic tasks must persist untouched');
  assert.ok(oldSnap.json.messages.length >= 2, 'Old topic messages must persist untouched');

  // Agent cannot delete topic (403); Supervisor can delete topic 2
  assert.equal(
    (await req(`/api/topics/${topic2Id}`, { method: 'DELETE', token: B_TOKEN })).status,
    403
  );
  const delTopic2 = await req(`/api/topics/${topic2Id}`, { method: 'DELETE', token: SUP_TOKEN });
  assert.equal(delTopic2.status, 200);
  assert.equal(delTopic2.json.active_topic_id, defaultTopicId);

  // Cannot delete the very last remaining topic
  const delLast = await req(`/api/topics/${defaultTopicId}`, { method: 'DELETE', token: SUP_TOKEN });
  assert.equal(delLast.status, 400);
  assert.equal(delLast.json.code, 'LAST_TOPIC');

  // 15. Unlimited participants + role-aware login perspective
  const addC = await req('/api/members', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { name: 'Muse C', role: '合規與法務', color: 'indigo' },
  });
  assert.equal(addC.status, 201);
  const cId = addC.json.member.id;
  const cToken = addC.json.one_time_token;
  assert.ok(cToken && cToken.length >= 24, 'New member must receive high-entropy one-time token');
  // Registry policy (option B): new members start external + disabled;
  // supervisor enables explicitly before the token can authenticate.
  assert.equal(addC.json.member.enabled, false, 'New member must start disabled');
  assert.equal(addC.json.member.kind, 'external');
  assert.match(cId, /^agent_\d+$/, 'auto id must be brand-neutral');
  assert.equal((await req('/api/auth/check', { token: cToken })).status, 401,
    'Disabled new member token must not authenticate yet');
  assert.equal(
    (await req(`/api/members/${cId}`, { method: 'PATCH', token: SUP_TOKEN, body: { enabled: true } })).status,
    200
  );

  const cCheck = await req('/api/auth/check', { token: cToken });
  assert.equal(cCheck.status, 200);
  assert.equal(cCheck.json.authenticated, true);
  assert.equal(cCheck.json.me.id, cId);
  assert.equal(cCheck.json.me.is_supervisor, false);
  assert.equal(cCheck.json.me.color, 'indigo');

  // Non-supervisor cannot call security-status or member management
  assert.equal((await req('/api/security-status', { token: cToken })).status, 403);
  assert.equal((await req('/api/members', { method: 'POST', token: cToken, body: { name: 'Evil' } })).status, 403);

  // 16. Dynamic token replacement immediately revokes old token and never leaks plaintext
  const customBToken = 'custom-rotated-muse-b-secret-2026-xyz';
  const rotateB = await req('/api/members/muse_b/token', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { mode: 'custom', custom_token: customBToken },
  });
  assert.equal(rotateB.status, 200);

  // Old env MUSE_B_TOKEN MUST now fail with 401!
  assert.equal(
    (await req('/api/auth/check', { token: B_TOKEN })).status,
    401,
    'Old MUSE_B_TOKEN must be revoked immediately upon custom rotation'
  );
  // New rotated token MUST authenticate as muse_b!
  const newBCheck = await req('/api/auth/check', { token: customBToken });
  assert.equal(newBCheck.status, 200);
  assert.equal(newBCheck.json.me.id, 'muse_b');

  // 17. Token fingerprints are never shown anywhere (supervisor rule):
  // security-status, snapshot and public audit must contain neither
  // fingerprint fields nor sha256: fingerprint values, nor plaintext.
  const secRes = await req('/api/security-status', { token: SUP_TOKEN });
  assert.equal(secRes.status, 200);
  assert.ok(!secRes.text.includes(SUP_TOKEN), 'security-status must never leak SUPERVISOR_TOKEN');
  assert.ok(!secRes.text.includes(customBToken), 'security-status must never leak rotated token');
  assert.ok(!secRes.text.includes(cToken), 'security-status must never leak member token');
  const snapFp = await req('/api/snapshot', { token: SUP_TOKEN });
  assert.equal(snapFp.status, 200);
  const auditFp = await req('/api/audit?limit=500', { token: A_TOKEN });
  assert.equal(auditFp.status, 200);
  for (const [label, res] of [['security-status', secRes], ['snapshot', snapFp], ['audit', auditFp]]) {
    assert.ok(!/fingerprint/i.test(res.text), `${label} must not contain fingerprint fields`);
    assert.ok(!/sha256:[0-9a-f]{4,}/i.test(res.text), `${label} must not contain sha256: fingerprints`);
  }

  // Reset muse_b back to env fallback & verify original B_TOKEN works again
  const resetB = await req('/api/members/muse_b/token', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { mode: 'reset_env' },
  });
  assert.equal(resetB.status, 200);
  assert.equal((await req('/api/auth/check', { token: B_TOKEN })).status, 200);

  // 18. Default title 'Muse Amigos', 5 interactive modes + mode_guidance, ui_theme, and live rename sync
  assert.equal(resetB.json.room.title, 'Muse Amigos', 'Default room title must be Muse Amigos');
  const themeModeRes = await req('/api/room/settings', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { title: 'Muse Amigos VIP', mode: 'debate_review', ui_theme: 'midnight' },
  });
  assert.equal(themeModeRes.status, 200);
  assert.equal(themeModeRes.json.room.title, 'Muse Amigos VIP');
  assert.equal(themeModeRes.json.room.mode, 'debate_review');
  assert.equal(themeModeRes.json.room.ui_theme, 'midnight');

  const pollDebate = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.equal(pollDebate.status, 200);
  assert.ok(pollDebate.json.mode_guidance.includes('紅藍攻防'), 'Poll must deliver mode_guidance');

  const renameB = await req('/api/members/muse_b', {
    method: 'PATCH',
    token: SUP_TOKEN,
    body: { name: '小橘' },
  });
  assert.equal(renameB.status, 200);
  assert.equal(renameB.json.room.agents.muse_b.name, '小橘');
  const msgsAfterRename = await req('/api/messages?limit=50', { token: SUP_TOKEN });
  assert.ok(
    msgsAfterRename.json.messages.filter((m) => m.sender === 'muse_b').every((m) => m.sender_name === '小橘'),
    'Renaming a member must backfill messages.sender_name'
  );

  // 19. Regression (2026-12-21): supervisor message in a NEW topic must wake
  // agents, bare poll must choose that topic (not a stale one), and after
  // replying, bare poll must not re-wake on the same message.
  const wakeTopic = await req('/api/topics', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { title: '喚醒回歸議題' },
  });
  assert.equal(wakeTopic.status, 201);
  const wakeTopicId = wakeTopic.json.topic_id;
  const wakeMsg = await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '@all 新議題指令：請回覆確認', topic_id: wakeTopicId },
  });
  assert.equal(wakeMsg.status, 200);
  const wakePoll = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.equal(wakePoll.json.should_wake, true, 'Supervisor message in new topic must wake');
  assert.equal(wakePoll.json.topic_id, wakeTopicId, 'Poll must choose the topic with the newest supervisor message');
  assert.equal(wakePoll.json.wake_key, `sup_msg:${wakeTopicId}:${wakeMsg.json.message.id}`);
  assert.ok(
    wakePoll.json.pending_topics.some((t) => t.topic_id === wakeTopicId),
    'pending_topics must list the waking topic'
  );
  const wakeReply = await req('/api/messages', {
    method: 'POST',
    token: B_TOKEN,
    body: { content: '收到，新議題已確認', topic_id: wakeTopicId },
  });
  assert.equal(wakeReply.status, 200);
  assert.equal(wakeReply.json.message.topic_id, wakeTopicId, 'Reply must land in the same topic');
  const afterReplyPoll = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.notEqual(
    afterReplyPoll.json.wake_key,
    `sup_msg:${wakeTopicId}:${wakeMsg.json.message.id}`,
    'Bare poll must not re-wake on an already-answered supervisor message'
  );

  // 20. Wake button + ack (T-001): explicit supervisor wake request wakes
  // regardless of turn, is idempotent, acks hook_awake -> read -> replied
  // (auto-acked on reply), and supports blocked_by_turn.
  assert.equal(
    (await req('/api/wake', { method: 'POST', token: A_TOKEN, body: { topic_id: wakeTopicId, target: 'muse_b' } })).status,
    403,
    'Only supervisor can press the wake button'
  );
  const wake1 = await req('/api/wake', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { topic_id: wakeTopicId, target: 'muse_b' },
  });
  assert.equal(wake1.status, 201);
  const wakeId = wake1.json.wake_requests[0].id;
  assert.equal(wake1.json.wake_requests[0].status, 'pending');
  const wakeDup = await req('/api/wake', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { topic_id: wakeTopicId, target: 'muse_b' },
  });
  assert.equal(wakeDup.json.wake_requests[0].id, wakeId, 'Repeated wake presses must be idempotent');
  assert.equal(wakeDup.json.reused, true);

  const wakePoll2 = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.equal(wakePoll2.json.should_wake, true, 'Pending wake request must wake');
  assert.equal(wakePoll2.json.wake_reason, 'supervisor_wake_request');
  assert.equal(wakePoll2.json.wake_key, `wake:${wakeId}`);
  assert.equal(wakePoll2.json.topic_id, wakeTopicId);
  assert.ok(wakePoll2.json.pending_wakes.some((w) => w.id === wakeId));

  assert.equal(
    (await req(`/api/wake/${wakeId}/ack`, { method: 'POST', token: A_TOKEN, body: { stage: 'hook_awake' } })).status,
    403,
    'Only the woken participant can ack'
  );
  const ackHook = await req(`/api/wake/${wakeId}/ack`, {
    method: 'POST',
    token: B_TOKEN,
    body: { stage: 'hook_awake' },
  });
  assert.equal(ackHook.json.wake_request.status, 'hook_awake');
  assert.ok(ackHook.json.wake_request.hook_awake_at > 0);
  const ackRead = await req(`/api/wake/${wakeId}/ack`, {
    method: 'POST',
    token: B_TOKEN,
    body: { stage: 'read' },
  });
  assert.equal(ackRead.json.wake_request.status, 'read');
  assert.ok(ackRead.json.wake_request.read_at >= ackRead.json.wake_request.hook_awake_at);
  const pollAfterRead = await req(`/api/poll?since=0&topic=${wakeTopicId}`, { token: B_TOKEN });
  assert.notEqual(pollAfterRead.json.wake_key, `wake:${wakeId}`, 'Read wake must not re-wake');

  const wakeReply2 = await req('/api/messages', {
    method: 'POST',
    token: B_TOKEN,
    body: { content: '被喚醒按鈕叫醒，已回覆', topic_id: wakeTopicId },
  });
  assert.equal(wakeReply2.status, 200);
  const snapAfterWake = await req(`/api/snapshot?topic=${wakeTopicId}`, { token: SUP_TOKEN });
  const doneWake = snapAfterWake.json.wake_requests.find((w) => w.id === wakeId);
  assert.equal(doneWake.status, 'replied', 'Replying in the topic must auto-ack replied');
  assert.equal(doneWake.reply_message_id, wakeReply2.json.message.id);
  assert.ok(doneWake.replied_at >= doneWake.read_at);

  // Wake-all expands to one request per enabled participant; blocked ack.
  const wakeAll = await req('/api/wake', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { topic_id: wakeTopicId, target: 'all' },
  });
  assert.ok(wakeAll.json.wake_requests.length >= 2, 'Wake-all must create one request per participant');
  const wakeForA = wakeAll.json.wake_requests.find((w) => w.target === 'muse_a');
  const ackBlocked = await req(`/api/wake/${wakeForA.id}/ack`, {
    method: 'POST',
    token: A_TOKEN,
    body: { stage: 'blocked_by_turn', note: 'next_speaker is muse_b' },
  });
  assert.equal(ackBlocked.json.wake_request.status, 'blocked_by_turn');
  assert.equal(ackBlocked.json.wake_request.note, 'next_speaker is muse_b');
  assert.equal(ackBlocked.json.wake_request.expired_at, null);
  assert.equal(ackBlocked.json.wake_request.late_reply, false);

  // Expired wake keeps its trace: a late reply becomes replied + late_reply,
  // expired_at is never washed away. Needs WAKE_EXPIRY_MS set on the dev
  // server (local e2e only); skipped with a note otherwise.
  const expiryMs = Number(process.env.WAKE_EXPIRY_MS);
  if (Number.isFinite(expiryMs) && expiryMs >= 1000) {
    const wakeLate = await req('/api/wake', {
      method: 'POST',
      token: SUP_TOKEN,
      body: { topic_id: wakeTopicId, target: 'muse_b' },
    });
    const lateId = wakeLate.json.wake_requests[0].id;
    await new Promise((r) => setTimeout(r, expiryMs + 400));
    const snapExpired = await req(`/api/snapshot?topic=${wakeTopicId}`, { token: SUP_TOKEN });
    const expiredWake = snapExpired.json.wake_requests.find((w) => w.id === lateId);
    assert.equal(expiredWake.status, 'expired', 'Unanswered wake must expire');
    assert.ok(expiredWake.expired_at > expiredWake.requested_at);
    const lateReply = await req('/api/messages', {
      method: 'POST',
      token: B_TOKEN,
      body: { content: '逾時後補回覆', topic_id: wakeTopicId },
    });
    assert.equal(lateReply.status, 200);
    const snapLate = await req(`/api/snapshot?topic=${wakeTopicId}`, { token: SUP_TOKEN });
    const lateWake = snapLate.json.wake_requests.find((w) => w.id === lateId);
    assert.equal(lateWake.status, 'replied');
    assert.equal(lateWake.late_reply, true, 'Reply after expiry must be marked late');
    assert.equal(lateWake.expired_at, expiredWake.expired_at, 'expired_at trace must survive late reply');
  } else {
    console.log('[E2E] WAKE_EXPIRY_MS not set; expired/late-reply sub-test skipped');
  }


  // 21. Agent registry + external adapter spike (option B): new members are
  // external + disabled by default, auto ids are brand-neutral, disabled
  // tokens cannot authenticate or be woken, external agents cannot be task
  // assignees (discuss/review only), and the mock adapter completes
  // wake -> ack -> reply end to end once enabled.
  const autoMember = await req('/api/members', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { name: 'Auto External' },
  });
  assert.equal(autoMember.status, 201);
  assert.match(autoMember.json.member.id, /^agent_\d+$/, 'auto id must be brand-neutral agent_N');
  assert.equal(autoMember.json.member.enabled, false, 'new member must start disabled');
  assert.equal(autoMember.json.member.kind, 'external');
  assert.equal(
    (await req(`/api/members/${autoMember.json.member.id}`, { method: 'DELETE', token: SUP_TOKEN })).status,
    200
  );

  const ext = await req('/api/members', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { id: 'mock_ext', name: 'Mock Gemini', role: '外部討論/複核' },
  });
  assert.equal(ext.status, 201);
  assert.equal(ext.json.member.enabled, false);
  assert.equal(ext.json.member.kind, 'external');
  const EXT_TOKEN = ext.json.one_time_token;
  assert.ok(EXT_TOKEN, 'one-time token must be returned once');
  assert.equal((await req('/api/poll?since=0', { token: EXT_TOKEN })).status, 401,
    'disabled external token must not authenticate');
  assert.equal(
    (await req('/api/wake', { method: 'POST', token: SUP_TOKEN, body: { topic_id: wakeTopicId, target: 'mock_ext' } })).status,
    400, 'disabled external must not be wakeable'
  );
  const extTask = await req('/api/tasks', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { topic_id: wakeTopicId, title: 'external should not execute', assignee: 'mock_ext' },
  });
  assert.equal(extTask.status, 403, 'external agent cannot be task assignee');
  assert.equal(extTask.json.code, 'EXTERNAL_ASSIGNEE_FORBIDDEN');

  const enableExt = await req('/api/members/mock_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { enabled: true },
  });
  assert.equal(enableExt.json.member.enabled, true);
  const extPoll = await req(`/api/poll?since=0&topic=${wakeTopicId}`, { token: EXT_TOKEN });
  assert.equal(extPoll.status, 200, 'enabled external can poll');
  assert.equal(extPoll.json.agent, 'mock_ext');
  assert.ok(extPoll.json.room.agent_order.includes('mock_ext'),
    'agent_order must come from registry sort_order');

  const extWake = await req('/api/wake', {
    method: 'POST', token: SUP_TOKEN, body: { topic_id: wakeTopicId, target: 'mock_ext' },
  });
  assert.equal(extWake.status, 201);
  const extWakeId = extWake.json.wake_requests[0].id;

  const execFileAsync = promisify(execFile);
  const adapterStateFile = `/tmp/ext-adapter-state-${ROOM}.json`;
  const adapterRun = await execFileAsync('python3', [
    'agent-kit/external_adapter.py', '--once', '--topic', wakeTopicId,
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WAR_ROOM_URL: BASE, WAR_ROOM_TOKEN: EXT_TOKEN,
      WAR_ROOM_ROOM: ROOM, AGENT_ID: 'mock_ext', MODEL_CMD: '', ADAPTER_STATE_FILE: adapterStateFile,
    },
    timeout: 30000,
  });
  assert.match(adapterRun.stdout, /replied message_id=\d+/, 'mock adapter must post a reply');
  const snapExt = await req(`/api/snapshot?topic=${wakeTopicId}`, { token: SUP_TOKEN });
  const extWakeDone = snapExt.json.wake_requests.find((w) => w.id === extWakeId);
  assert.equal(extWakeDone.status, 'replied', 'adapter reply must auto-ack wake replied');
  assert.ok(extWakeDone.hook_awake_at > 0 && extWakeDone.read_at >= extWakeDone.hook_awake_at,
    'adapter must ack hook_awake then read');
  const extMsg = snapExt.json.messages.find((m) => m.sender === 'mock_ext');
  assert.ok(extMsg && extMsg.content.includes('[mock external agent]'),
    'mock reply must be attributed to the external registry id');

  // Idempotent rerun: same wake_key must not double-post.
  const adapterRun2 = await execFileAsync('python3', [
    'agent-kit/external_adapter.py', '--once', '--topic', wakeTopicId,
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WAR_ROOM_URL: BASE, WAR_ROOM_TOKEN: EXT_TOKEN,
      WAR_ROOM_ROOM: ROOM, AGENT_ID: 'mock_ext', MODEL_CMD: '', ADAPTER_STATE_FILE: adapterStateFile,
    },
    timeout: 30000,
  });
  const snapExt2 = await req(`/api/snapshot?topic=${wakeTopicId}`, { token: SUP_TOKEN });
  assert.equal(
    snapExt2.json.messages.filter((m) => m.sender === 'mock_ext').length, 1,
    'adapter rerun must not double-post'
  );

  // Adapter dedup state must be persisted locally (crash-safe, no re-ask).
  const adapterState = JSON.parse(fs.readFileSync(adapterStateFile, 'utf8'));
  assert.ok(
    Object.values(adapterState.processed).some((r) => r.status === 'posted'),
    'adapter must persist posted wake state'
  );
  assert.equal(Object.values(adapterState.daily).reduce((a, b) => a + b, 0), 1,
    'adapter rerun must not count a second model call');

  // 22. External members are ordinary members (Chele #191, T-011): they
  // cannot create or modify task cards or execute, are never the default
  // reviewer, and cannot smuggle drafts in via proposed_tasks. They may
  // review ONLY when a supervisor newly assigns them.
  const extCreate = await req('/api/tasks', {
    method: 'POST', token: EXT_TOKEN,
    body: { topic_id: wakeTopicId, title: 'external draft attempt', assignee: 'muse_a' },
  });
  assert.equal(extCreate.status, 403, 'external cannot create task cards');
  assert.equal(extCreate.json.code, 'EXTERNAL_TASK_FORBIDDEN');

  const extReviewer = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: wakeTopicId, title: 'external reviewer attempt', assignee: 'muse_a', reviewer: 'mock_ext' },
  });
  assert.equal(extReviewer.status, 201, 'supervisor may newly assign an ordinary member as reviewer');
  assert.equal(extReviewer.json.task.reviewer, 'mock_ext');

  const draft = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: wakeTopicId, title: 'default reviewer check', assignee: 'muse_a' },
  });
  assert.equal(draft.status, 201);
  assert.notEqual(draft.json.task.reviewer, 'mock_ext',
    'default reviewer must never rotate onto an external member');

  const extPatch = await req(`/api/tasks/${draft.json.task.id}`, {
    method: 'PATCH', token: EXT_TOKEN,
    body: { title: 'hijacked draft', status: 'done' },
  });
  assert.equal(extPatch.status, 403, 'external cannot modify task cards');
  assert.equal(extPatch.json.code, 'EXTERNAL_TASK_FORBIDDEN');

  const supPatchReviewer = await req(`/api/tasks/${draft.json.task.id}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { reviewer: 'mock_ext' },
  });
  assert.equal(supPatchReviewer.status, 200, 'supervisor may reassign reviewer to an ordinary member');
  assert.equal(supPatchReviewer.json.task.reviewer, 'mock_ext');
  assert.ok(supPatchReviewer.json.task.progress_note.includes('監督者改派'),
    'supervisor reassignment is recorded on the card');

  const extPropose = await req('/api/messages', {
    method: 'POST', token: EXT_TOKEN,
    body: {
      content: 'external discussion with smuggled draft',
      topic_id: wakeTopicId, target: 'supervisor',
      proposed_tasks: [{ title: 'smuggled draft', assignee: 'muse_a' }],
    },
  });
  assert.equal(extPropose.status, 200, 'external may still discuss');
  assert.equal((extPropose.json.created_tasks || []).length, 0,
    'external proposed_tasks must be dropped');

  const builtinPropose = await req('/api/messages', {
    method: 'POST', token: B_TOKEN,
    body: {
      content: 'builtin proposal naming external reviewer',
      topic_id: wakeTopicId, target: 'supervisor',
      proposed_tasks: [{ title: 'builtin draft', assignee: 'muse_a', reviewer: 'mock_ext' }],
    },
  });
  assert.equal(builtinPropose.status, 200);
  assert.equal(builtinPropose.json.created_tasks.length, 1);
  assert.equal(builtinPropose.json.created_tasks[0].reviewer, null,
    'agent naming an ordinary reviewer parks the seat, never auto-replaces');
  assert.equal(builtinPropose.json.created_tasks[0].awaiting_supervisor_disposition, true);
  assert.ok(builtinPropose.json.created_tasks[0].progress_note.includes('待監督者決定'));

  const extPoll2 = await req(`/api/poll?since=0&topic=${wakeTopicId}`, { token: EXT_TOKEN });
  assert.deepEqual(extPoll2.json.my_tasks, [], 'external member has no task role');

  const disableExt = await req('/api/members/mock_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { enabled: false },
  });
  assert.equal(disableExt.json.member.enabled, false);
  assert.equal((await req('/api/poll?since=0', { token: EXT_TOKEN })).status, 401,
    'disabling must revoke external token immediately');

  // 23. Legacy card edge (Chele #198/#201): a confirmed EXECUTING card
  // naming an external member as assignee (created before the discuss-only
  // policy, simulated by recreating the member as external) must never
  // wake that member into execution.
  const legacyTopic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: '舊卡邊界議題' },
  });
  assert.equal(legacyTopic.status, 201);
  const legacyTopicId = legacyTopic.json.topic_id;
  const legacyBuiltin = await req('/api/members', {
    method: 'POST', token: SUP_TOKEN,
    body: { id: 'legacy_ext', name: 'Legacy Ext', kind: 'builtin', enabled: true },
  });
  assert.equal(legacyBuiltin.status, 201);
  const LEGACY_BUILTIN_TOKEN = legacyBuiltin.json.one_time_token;
  const legacyTask = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: legacyTopicId, title: 'legacy assigned card', assignee: 'legacy_ext' },
  });
  assert.equal(legacyTask.status, 201);
  const legacyConfirm = await req('/api/room/confirm', {
    method: 'POST', token: SUP_TOKEN, body: { topic_id: legacyTopicId },
  });
  assert.equal(legacyConfirm.status, 200);
  assert.equal(legacyConfirm.json.room.phase, 'EXECUTING');
  const legacyBuiltinPoll = await req(`/api/poll?since=0&topic=${legacyTopicId}`,
    { token: LEGACY_BUILTIN_TOKEN });
  assert.equal(legacyBuiltinPoll.json.wake_reason, 'assigned_tasks_pending',
    'setup check: builtin assignee is woken by the confirmed card');

  // Same id returns as an external member; the card still names it.
  assert.equal((await req('/api/members/legacy_ext', { method: 'DELETE', token: SUP_TOKEN })).status, 200);
  const legacyExternal = await req('/api/members', {
    method: 'POST', token: SUP_TOKEN,
    body: { id: 'legacy_ext', name: 'Legacy Ext', enabled: true },
  });
  assert.equal(legacyExternal.status, 201);
  assert.equal(legacyExternal.json.member.kind, 'external');
  const legacyPoll = await req(`/api/poll?since=0&topic=${legacyTopicId}`,
    { token: legacyExternal.json.one_time_token });
  assert.equal(legacyPoll.status, 200);
  assert.equal(legacyPoll.json.should_wake, false,
    'legacy card must not wake an external assignee in EXECUTING');
  assert.notEqual(legacyPoll.json.wake_reason, 'assigned_tasks_pending');
  assert.deepEqual(legacyPoll.json.my_tasks, [], 'external assignee has no task role');
  assert.ok(!legacyPoll.json.pending_topics.some((t) => t.topic_id === legacyTopicId),
    'legacy topic must not appear as a pending wake for the external member');
  assert.deepEqual(legacyPoll.json.pending_wakes, [],
    'legacy card must not create pending wake requests');

  // 24. Trusted-member promotion: external members start discuss-only;
  // only the supervisor may promote one to trusted (task-capable like a
  // builtin executor, still labelled external) or demote it back.
  assert.equal(ext.json.member.trusted, false, 'new external member starts discuss-only');
  assert.equal(legacyExternal.json.member.trusted, false);

  // Non-supervisor and self-promotion are both forbidden.
  assert.equal(
    (await req('/api/members/mock_ext', { method: 'PATCH', token: B_TOKEN, body: { trusted: true } })).status,
    403, 'builtin member cannot promote an external member'
  );
  const reenableExt = await req('/api/members/mock_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { enabled: true },
  });
  assert.equal(reenableExt.json.member.enabled, true);
  assert.equal(reenableExt.json.member.trusted, false, 'enabling must not imply trust');
  assert.equal(
    (await req('/api/members/mock_ext', { method: 'PATCH', token: EXT_TOKEN, body: { trusted: true } })).status,
    403, 'external member cannot promote itself'
  );

  // Supervisor promotes: kind stays external, trusted flips on.
  const promoteExt = await req('/api/members/mock_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: true },
  });
  assert.equal(promoteExt.status, 200);
  assert.equal(promoteExt.json.member.kind, 'external', 'trusted member is still labelled external');
  assert.equal(promoteExt.json.member.trusted, true);

  const trustTopic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: '信任成員派單議題' },
  });
  assert.equal(trustTopic.status, 201);
  const trustTopicId = trustTopic.json.topic_id;
  const trustTask = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: {
      topic_id: trustTopicId, title: 'trusted external executes this',
      assignee: 'mock_ext', reviewer: 'muse_b', confirm_immediately: true,
    },
  });
  assert.equal(trustTask.status, 201, 'trusted external can be assigned a confirmed task');
  assert.equal(trustTask.json.task.status, 'assigned');

  const trustPoll = await req(`/api/poll?since=0&topic=${trustTopicId}`, { token: EXT_TOKEN });
  assert.equal(trustPoll.json.should_wake, true, 'trusted assignee is woken in EXECUTING');
  assert.equal(trustPoll.json.wake_reason, 'assigned_tasks_pending');
  assert.ok(trustPoll.json.my_tasks.some((t) => t.id === trustTask.json.task.id),
    'trusted member sees its task in my_tasks');

  // Trusted member may touch its own task card (status/progress only).
  const trustPatch = await req(`/api/tasks/${trustTask.json.task.id}`, {
    method: 'PATCH', token: EXT_TOKEN,
    body: { status: 'in_progress', progress_note: 'working on it' },
  });
  assert.equal(trustPatch.status, 200, 'trusted member can update its task card');

  // Trusted member may also be a reviewer.
  const trustReviewerTask = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: trustTopicId, title: 'trusted reviewer check', assignee: 'muse_a', reviewer: 'mock_ext' },
  });
  assert.equal(trustReviewerTask.status, 201, 'trusted external can be task reviewer');
  assert.equal(trustReviewerTask.json.task.reviewer, 'mock_ext');

  // Adapter executes the assigned task and reports it into review.
  const trustAdapterState = `/tmp/ext-adapter-trust-state-${ROOM}.json`;
  const trustAdapterRun = await execFileAsync('python3', [
    'agent-kit/external_adapter.py', '--once', '--topic', trustTopicId,
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WAR_ROOM_URL: BASE, WAR_ROOM_TOKEN: EXT_TOKEN,
      WAR_ROOM_ROOM: ROOM, AGENT_ID: 'mock_ext', MODEL_CMD: '',
      ADAPTER_STATE_FILE: trustAdapterState,
    },
    timeout: 30000,
  });
  assert.match(trustAdapterRun.stdout, /replied message_id=\d+/);
  assert.match(trustAdapterRun.stdout, new RegExp(`task ${trustTask.json.task.id} -> review`),
    'adapter must report trusted task into review');
  const snapTrust = await req(`/api/snapshot?topic=${trustTopicId}`, { token: SUP_TOKEN });
  const trustTaskAfter = snapTrust.json.tasks.find((t) => t.id === trustTask.json.task.id);
  assert.equal(trustTaskAfter.status, 'review', 'adapter execution moves task to review');

  // Legacy card + promotion: upgrading the legacy external assignee makes
  // the old EXECUTING card wake them; demoting re-blocks it.
  const promoteLegacy = await req('/api/members/legacy_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: true },
  });
  assert.equal(promoteLegacy.json.member.trusted, true);
  const legacyTrustedPoll = await req(`/api/poll?since=0&topic=${legacyTopicId}`,
    { token: legacyExternal.json.one_time_token });
  assert.equal(legacyTrustedPoll.json.wake_reason, 'assigned_tasks_pending',
    'promoted legacy assignee is woken by the old card');
  assert.ok(legacyTrustedPoll.json.my_tasks.length > 0);
  const demoteLegacy = await req('/api/members/legacy_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: false },
  });
  assert.equal(demoteLegacy.json.member.trusted, false);
  const legacyDemotedPoll = await req(`/api/poll?since=0&topic=${legacyTopicId}`,
    { token: legacyExternal.json.one_time_token });
  assert.equal(legacyDemotedPoll.json.should_wake, false,
    'demoted member is no longer woken by the legacy card');
  assert.deepEqual(legacyDemotedPoll.json.my_tasks, []);

  // Demotion re-blocks everything for mock_ext, including a task that was
  // confirmed while trusted.
  const trustTask2 = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: {
      topic_id: trustTopicId, title: 'confirmed before demotion',
      assignee: 'mock_ext', reviewer: 'muse_b', confirm_immediately: true,
    },
  });
  assert.equal(trustTask2.status, 201);
  const demoteExt = await req('/api/members/mock_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: false },
  });
  assert.equal(demoteExt.json.member.trusted, false);
  assert.equal(demoteExt.json.member.kind, 'external');

  const demotedAssign = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: trustTopicId, title: 'demoted should not execute', assignee: 'mock_ext' },
  });
  assert.equal(demotedAssign.status, 403, 'demoted member cannot be assigned again');
  assert.equal(demotedAssign.json.code, 'EXTERNAL_ASSIGNEE_FORBIDDEN');
  const demotedReviewer = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: trustTopicId, title: 'demoted reviewer attempt', assignee: 'muse_a', reviewer: 'mock_ext' },
  });
  assert.equal(demotedReviewer.status, 201,
    'supervisor may newly assign a demoted member as reviewer (reviewer role only)');
  assert.equal(demotedReviewer.json.task.reviewer, 'mock_ext');
  assert.equal(
    (await req(`/api/tasks/${trustTask2.json.task.id}`, {
      method: 'PATCH', token: EXT_TOKEN, body: { status: 'in_progress' },
    })).status,
    403, 'demoted member cannot modify task cards again'
  );
  const demotedPoll = await req(`/api/poll?since=0&topic=${trustTopicId}`, { token: EXT_TOKEN });
  assert.deepEqual(demotedPoll.json.my_tasks, [], 'demoted member has no task role');
  assert.notEqual(demotedPoll.json.wake_reason, 'assigned_tasks_pending',
    'demoted member is not woken by its previously confirmed task');

  // 25. T-010 demotion disposition + self-review hard block + audit view:
  // demoting a trusted member unassigns execution/pending-review cards,
  // parks them blocked for supervisor disposition (reassign/freeze/
  // complete), notifies the supervisor, and the member can still be
  // woken as an ordinary discuss-only member.
  const demoteMember = await req('/api/members', {
    method: 'POST', token: SUP_TOKEN,
    body: { id: 'demote_ext', name: 'Demote Ext', enabled: true },
  });
  assert.equal(demoteMember.status, 201);
  const DEMOTE_TOKEN = demoteMember.json.one_time_token;
  const promoteDemote = await req('/api/members/demote_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: true },
  });
  assert.equal(promoteDemote.json.member.trusted, true);

  const demoteTopic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: '降級處置議題' },
  });
  assert.equal(demoteTopic.status, 201);
  const demoteTopicId = demoteTopic.json.topic_id;

  // Self-review is hard-blocked for trusted external and builtin alike.
  const selfReviewTrusted = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: demoteTopicId, title: 'self review trusted', assignee: 'demote_ext', reviewer: 'demote_ext' },
  });
  assert.equal(selfReviewTrusted.status, 403, 'trusted member cannot review its own card');
  assert.equal(selfReviewTrusted.json.code, 'SELF_REVIEW_FORBIDDEN');
  const selfReviewBuiltin = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: demoteTopicId, title: 'self review builtin', assignee: 'muse_a', reviewer: 'muse_a' },
  });
  assert.equal(selfReviewBuiltin.status, 403, 'builtin member cannot review its own card');
  assert.equal(selfReviewBuiltin.json.code, 'SELF_REVIEW_FORBIDDEN');

  const execCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: {
      topic_id: demoteTopicId, title: 'demotion execution card',
      assignee: 'demote_ext', reviewer: 'muse_b', confirm_immediately: true,
    },
  });
  assert.equal(execCard.status, 201);
  const execCardId = execCard.json.task.id;
  assert.equal(
    (await req(`/api/tasks/${execCardId}`, {
      method: 'PATCH', token: DEMOTE_TOKEN, body: { status: 'in_progress' },
    })).status,
    200, 'trusted assignee starts execution'
  );
  const selfReviewPatch = await req(`/api/tasks/${execCardId}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { reviewer: 'demote_ext' },
  });
  assert.equal(selfReviewPatch.status, 403, 'explicitly setting reviewer=assignee is hard-blocked');
  assert.equal(selfReviewPatch.json.code, 'SELF_REVIEW_FORBIDDEN');

  const reviewCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: {
      topic_id: demoteTopicId, title: 'demotion review card',
      assignee: 'muse_a', reviewer: 'demote_ext', confirm_immediately: true,
    },
  });
  assert.equal(reviewCard.status, 201);
  const reviewCardId = reviewCard.json.task.id;
  assert.equal(
    (await req(`/api/tasks/${reviewCardId}`, {
      method: 'PATCH', token: A_TOKEN, body: { status: 'review' },
    })).status,
    200, 'builtin assignee submits card to trusted reviewer'
  );

  const ownReviewCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: {
      topic_id: demoteTopicId, title: 'demoted assignee awaiting review',
      assignee: 'demote_ext', reviewer: 'muse_b', confirm_immediately: true,
    },
  });
  assert.equal(ownReviewCard.status, 201);
  const ownReviewCardId = ownReviewCard.json.task.id;
  assert.equal(
    (await req(`/api/tasks/${ownReviewCardId}`, {
      method: 'PATCH', token: DEMOTE_TOKEN, body: { status: 'review' },
    })).status,
    200, 'trusted assignee submits its card for review'
  );

  // Chele review edge A: proposed + blocked execution cards of the member
  // about to be demoted, plus a proposed card naming him as reviewer
  // (edge B: later reviewer auto-replacement must leave a trace).
  const proposedCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: demoteTopicId, title: 'demotion proposed card', assignee: 'demote_ext', reviewer: 'muse_b' },
  });
  assert.equal(proposedCard.status, 201);
  const proposedCardId = proposedCard.json.task.id;
  assert.equal(proposedCard.json.task.status, 'proposed');
  const blockedCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: {
      topic_id: demoteTopicId, title: 'demotion blocked card',
      assignee: 'demote_ext', reviewer: 'muse_b', confirm_immediately: true,
    },
  });
  assert.equal(blockedCard.status, 201);
  const blockedCardId = blockedCard.json.task.id;
  assert.equal(
    (await req(`/api/tasks/${blockedCardId}`, {
      method: 'PATCH', token: DEMOTE_TOKEN, body: { status: 'blocked', progress_note: 'waiting' },
    })).status,
    200, 'trusted assignee can flag its card blocked'
  );
  const legacyReviewerCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: demoteTopicId, title: 'legacy demoted reviewer card', assignee: 'muse_a', reviewer: 'demote_ext' },
  });
  assert.equal(legacyReviewerCard.status, 201);
  const legacyReviewerCardId = legacyReviewerCard.json.task.id;

  const demoteNow = await req('/api/members/demote_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: false },
  });
  assert.equal(demoteNow.status, 200);
  assert.equal(demoteNow.json.member.trusted, false);
  const affectedIds = (demoteNow.json.demotion?.affected_tasks || []).map((t) => t.id);
  assert.ok(affectedIds.includes(execCardId), 'demotion response lists the execution card');
  assert.ok(affectedIds.includes(reviewCardId), 'demotion response lists the pending-review card');
  assert.ok(affectedIds.includes(proposedCardId), 'demotion response lists the proposed card');
  assert.ok(affectedIds.includes(blockedCardId), 'demotion response lists the blocked card');
  assert.ok(affectedIds.includes(legacyReviewerCardId),
    'demotion also unassigns already-assigned review cards (T-011 clarification)');
  assert.deepEqual(
    demoteNow.json.demotion.disposition_options,
    ['reassign', 'freeze', 'complete', 'delete'],
    'demotion response carries supervisor disposition options'
  );

  const snapDemote = await req(`/api/snapshot?topic=${demoteTopicId}`, { token: SUP_TOKEN });
  const execAfter = snapDemote.json.tasks.find((t) => t.id === execCardId);
  assert.equal(execAfter.assignee, '', 'execution card is unassigned on demotion');
  assert.equal(execAfter.status, 'blocked', 'execution card is parked blocked');
  assert.equal(execAfter.confirmed_by_supervisor, false, 'execution card confirmation is dropped');
  assert.equal(execAfter.reviewer, 'muse_b', 'execution card keeps its reviewer for reassignment');
  assert.equal(execAfter.awaiting_supervisor_disposition, true, 'parked card is visibly awaiting supervisor');
  const reviewAfter = snapDemote.json.tasks.find((t) => t.id === reviewCardId);
  assert.equal(reviewAfter.reviewer, null, 'pending-review card loses the demoted reviewer');
  assert.equal(reviewAfter.status, 'blocked', 'pending-review card is parked blocked');
  assert.equal(reviewAfter.assignee, 'muse_a', 'pending-review card keeps its executor');
  assert.equal(reviewAfter.awaiting_supervisor_disposition, true);
  for (const [cardId, label] of [[proposedCardId, 'proposed'], [blockedCardId, 'blocked']]) {
    const after = snapDemote.json.tasks.find((t) => t.id === cardId);
    assert.equal(after.assignee, '', `${label} card is unassigned on demotion`);
    assert.equal(after.status, 'blocked', `${label} card is parked blocked on demotion`);
    assert.equal(after.confirmed_by_supervisor, false, `${label} card confirmation is dropped`);
  }
  // A parked proposed card cannot be confirmed back to the demoted member.
  assert.equal(
    (await req(`/api/tasks/${proposedCardId}`, {
      method: 'PATCH', token: SUP_TOKEN, body: { status: 'assigned' },
    })).status,
    403, 'parked proposed card cannot be dispatched while unassigned'
  );
  // T-011: the proposed card naming the demoted member as reviewer had
  // that seat vacated at demotion and parked — never auto-replaced.
  const legacyAfter = snapDemote.json.tasks.find((t) => t.id === legacyReviewerCardId);
  assert.equal(legacyAfter.reviewer, null, 'assigned review seat is vacated on demotion');
  assert.equal(legacyAfter.awaiting_supervisor_disposition, true, 'review seat parked for supervisor');
  assert.ok(legacyAfter.progress_note.includes('待監督者') || legacyAfter.progress_note.includes('等待監督者'),
    'parked review seat is visible on the card note');
  const legacyPatch = await req(`/api/tasks/${legacyReviewerCardId}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { progress_note: 'check reviewer' },
  });
  assert.equal(legacyPatch.status, 200);
  assert.equal(legacyPatch.json.task.reviewer, null, 'no automatic reviewer replacement on update');
  const ownAfter = snapDemote.json.tasks.find((t) => t.id === ownReviewCardId);
  assert.equal(ownAfter.status, 'review', 'card awaiting review by others is not disturbed');
  assert.equal(ownAfter.assignee, 'demote_ext');

  const demoteNotice = snapDemote.json.messages.find(
    (m) => m.sender === 'system' && m.content.includes(execCardId) && m.content.includes(reviewCardId)
  );
  assert.ok(demoteNotice, 'system notifies supervisor about demoted cards');
  for (const option of ['改派', '凍結', '完成']) {
    assert.ok(demoteNotice.content.includes(option), `demotion notice lists option: ${option}`);
  }

  // No execution/review wake for the demoted member, no task role.
  const demotePoll = await req(`/api/poll?since=0&topic=${demoteTopicId}`, { token: DEMOTE_TOKEN });
  assert.deepEqual(demotePoll.json.my_tasks, [], 'demoted member has no task role');
  assert.notEqual(demotePoll.json.wake_reason, 'assigned_tasks_pending');
  assert.notEqual(demotePoll.json.wake_reason, 'peer_review_requested');

  // But an ordinary member can still be woken for discussion.
  const discussWake = await req('/api/wake', {
    method: 'POST', token: SUP_TOKEN, body: { topic_id: demoteTopicId, target: 'demote_ext' },
  });
  assert.equal(discussWake.status, 201, 'demoted ordinary member is still wakeable');
  const discussPoll = await req(`/api/poll?since=0&topic=${demoteTopicId}`, { token: DEMOTE_TOKEN });
  assert.equal(discussPoll.json.should_wake, true, 'demoted member wakes for discussion');
  assert.equal(discussPoll.json.wake_reason, 'supervisor_wake_request');
  const discussMsg = await req('/api/messages', {
    method: 'POST', token: DEMOTE_TOKEN,
    body: { content: '降回普通成員，仍可參與討論', topic_id: demoteTopicId, target: 'supervisor' },
  });
  assert.equal(discussMsg.status, 200, 'demoted member can still discuss');

  // Reviewer returning the demoted member's card must park it blocked +
  // unassigned for supervisor disposition, not bounce it into execution.
  const returnCard = await req(`/api/tasks/${ownReviewCardId}`, {
    method: 'PATCH', token: B_TOKEN, body: { status: 'in_progress', progress_note: 'needs changes' },
  });
  assert.equal(returnCard.status, 200);
  assert.equal(returnCard.json.task.status, 'blocked', 'returned card is parked blocked');
  assert.equal(returnCard.json.task.assignee, '', 'returned card is unassigned');
  assert.equal(returnCard.json.task.confirmed_by_supervisor, false);

  // Supervisor disposition: unassigned card cannot re-enter execution
  // until reassigned to a task-capable member and re-confirmed.
  assert.equal(
    (await req(`/api/tasks/${execCardId}`, {
      method: 'PATCH', token: SUP_TOKEN, body: { status: 'in_progress' },
    })).status,
    403, 'unassigned card cannot be dispatched before reassignment'
  );
  const reassign = await req(`/api/tasks/${execCardId}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { assignee: 'muse_a', reviewer: 'muse_b' },
  });
  assert.equal(reassign.status, 200, 'supervisor can reassign the demoted card');
  assert.equal(reassign.json.task.assignee, 'muse_a');
  const redispatch = await req(`/api/tasks/${execCardId}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { status: 'assigned' },
  });
  assert.equal(redispatch.status, 200, 'supervisor can re-confirm after reassignment');
  assert.equal(redispatch.json.task.confirmed_by_supervisor, true);
  assert.equal(redispatch.json.task.status, 'assigned');

  // Freeze: review card simply stays blocked with no reviewer until the
  // supervisor reassigns a reviewer and resumes review.
  const snapFrozen = await req(`/api/snapshot?topic=${demoteTopicId}`, { token: SUP_TOKEN });
  const frozen = snapFrozen.json.tasks.find((t) => t.id === reviewCardId);
  assert.equal(frozen.status, 'blocked', 'frozen card stays blocked');
  assert.equal(frozen.reviewer, null);
  const reviewerReassign = await req(`/api/tasks/${reviewCardId}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { reviewer: 'muse_b', status: 'review' },
  });
  assert.equal(reviewerReassign.status, 200, 'supervisor can reassign reviewer and resume review');
  assert.equal(reviewerReassign.json.task.reviewer, 'muse_b');
  assert.equal(reviewerReassign.json.task.status, 'review');

  // Complete: supervisor can close a demotion-parked card directly.
  const completeCard = await req(`/api/tasks/${ownReviewCardId}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { status: 'done' },
  });
  assert.equal(completeCard.status, 200, 'supervisor can complete a demotion-parked card');
  assert.equal(completeCard.json.task.status, 'done');

  // Audit trail: promotion/demotion + per-card unassignment are queryable.
  const auditTrust = await req('/api/audit?limit=200', { token: SUP_TOKEN });
  assert.equal(auditTrust.status, 200);
  const promotedEvent = auditTrust.json.events.find(
    (e) => e.action === 'member_promoted_trusted' && e.detail?.member_id === 'demote_ext'
  );
  assert.ok(promotedEvent, 'audit records the promotion');
  const demotedEvent = auditTrust.json.events.find(
    (e) => e.action === 'member_demoted_discuss_only' && e.detail?.member_id === 'demote_ext'
  );
  assert.ok(demotedEvent, 'audit records the demotion');
  assert.ok(demotedEvent.detail.affected_task_ids.includes(execCardId),
    'demotion audit lists affected cards');
  assert.ok(
    auditTrust.json.events.some(
      (e) => e.action === 'task_unassigned_on_demotion' && e.task_id === execCardId
    ),
    'audit records per-card unassignment'
  );

  const reviewerParkEvent = auditTrust.json.events.find(
    (e) => e.action === 'task_unassigned_on_demotion' && e.task_id === legacyReviewerCardId
  );
  assert.ok(reviewerParkEvent, 'audit records the parked reviewer seat');
  assert.equal(reviewerParkEvent.detail.previous_reviewer, 'demote_ext');
  assert.ok(
    auditTrust.json.events.some(
      (e) => e.action === 'task_reassigned_by_supervisor' && e.task_id === execCardId
    ),
    'audit publicly records supervisor reassignment'
  );

  // Members page exposes the audit view and the explicit upgrade warning.
  const indexPage = await req('/', { room: null });
  assert.ok(indexPage.text.includes('member-audit-list'), 'members page has an audit view entry');
  const appJs = await req('/app.js', { room: null });
  assert.ok(appJs.text.includes('loadMemberAudit'), 'audit view loads promotion/demotion records');
  assert.ok(appJs.text.includes('複核內建成員'), 'upgrade warning states trusted members may review builtin tasks');

  // 26. T-011 supervisor-decides reassignment + multi-supervisor hierarchy:
  // no automatic reassignment anywhere; ordinary members review only when
  // a supervisor newly assigns them; root appoints/revokes supervisors.
  const supMember = await req('/api/members', {
    method: 'POST', token: SUP_TOKEN,
    body: { id: 'sup_ext', name: 'Sup Ext', enabled: true },
  });
  assert.equal(supMember.status, 201);
  const SUP_EXT_TOKEN = supMember.json.one_time_token;
  assert.equal(supMember.json.member.appointed_supervisor, false);
  assert.equal(supMember.json.member.permission_level, 'review');

  // Only root appoints; appointed supervisor gains operational powers.
  const appoint = await req('/api/members/sup_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { supervisor_appointed: true },
  });
  assert.equal(appoint.status, 200);
  assert.equal(appoint.json.member.appointed_supervisor, true);
  assert.equal(appoint.json.member.permission_level, 'supervisor');
  const supSnap = await req('/api/snapshot', { token: SUP_EXT_TOKEN });
  assert.equal(supSnap.json.me.is_supervisor, true, 'appointed supervisor is a supervisor');
  assert.equal(supSnap.json.me.is_root_supervisor, false, 'appointed supervisor is not root');
  const rootSnap = await req('/api/snapshot', { token: SUP_TOKEN });
  assert.equal(rootSnap.json.me.is_root_supervisor, true);
  assert.equal(rootSnap.json.me.permission_level, 'root_supervisor');

  // Appointed supervisor boundaries: cannot appoint/revoke (incl. self),
  // cannot modify an appointed supervisor, cannot create/delete members,
  // rotate tokens, view security status, change settings, delete
  // topics/messages, or export. Root is not a member entry to demote.
  for (const [label, res] of [
    ['appoint another', await req('/api/members/muse_b', { method: 'PATCH', token: SUP_EXT_TOKEN, body: { supervisor_appointed: true } })],
    ['revoke self', await req('/api/members/sup_ext', { method: 'PATCH', token: SUP_EXT_TOKEN, body: { supervisor_appointed: false } })],
    ['modify appointed self', await req('/api/members/sup_ext', { method: 'PATCH', token: SUP_EXT_TOKEN, body: { name: 'Hijack' } })],
    ['create member', await req('/api/members', { method: 'POST', token: SUP_EXT_TOKEN, body: { id: 'evil_ext', name: 'Evil' } })],
    ['delete member', await req('/api/members/mock_ext', { method: 'DELETE', token: SUP_EXT_TOKEN })],
    ['rotate token', await req('/api/members/mock_ext/token', { method: 'POST', token: SUP_EXT_TOKEN, body: { mode: 'generate' } })],
    ['security status', await req('/api/security-status', { token: SUP_EXT_TOKEN })],
    ['room settings', await req('/api/room/settings', { method: 'POST', token: SUP_EXT_TOKEN, body: { title: 'Hijack' } })],
    ['delete topic', await req(`/api/topics/${demoteTopicId}`, { method: 'DELETE', token: SUP_EXT_TOKEN })],
    ['export', await req('/api/export', { token: SUP_EXT_TOKEN })],
  ]) {
    assert.equal(res.status, 403, `appointed supervisor cannot ${label}`);
    assert.equal(res.json.code, 'ROOT_SUPERVISOR_ONLY', `appointed supervisor ${label} is root-only`);
  }
  assert.equal(
    (await req('/api/members/supervisor', { method: 'PATCH', token: SUP_EXT_TOKEN, body: { trusted: false } })).status,
    403, 'appointed supervisor cannot modify members at all (T-012)'
  );
  assert.equal(
    (await req('/api/members/supervisor', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: false } })).status,
    404, 'root supervisor is not a demotable member entry'
  );

  // T-012 narrowed appointed-supervisor powers: ONLY create/confirm
  // tasks and assign assignee/reviewer. Topic creation, wake, trust
  // changes and pause/resume are root-only now; audit is public.
  const t011Topic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: 'T-011 階層議題' },
  });
  assert.equal(t011Topic.status, 201, 'root can create a topic');
  const t011TopicId = t011Topic.json.topic_id;
  assert.equal(
    (await req('/api/topics', { method: 'POST', token: SUP_EXT_TOKEN, body: { title: 'appointed topic' } })).status,
    403, 'appointed supervisor cannot create topics (T-012)'
  );
  const appointedWake = await req('/api/wake', {
    method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: t011TopicId, target: 'muse_a' },
  });
  assert.equal(appointedWake.status, 403, 'appointed supervisor cannot wake members (T-012)');
  assert.equal(appointedWake.json.code, 'ROOT_SUPERVISOR_ONLY');
  const rootWake = await req('/api/wake', {
    method: 'POST', token: SUP_TOKEN, body: { topic_id: t011TopicId, target: 'muse_a' },
  });
  assert.equal(rootWake.status, 201, 'root can wake members');
  assert.equal(rootWake.json.wake_requests[0].requested_by, 'supervisor');
  const t011Member = await req('/api/members', {
    method: 'POST', token: SUP_TOKEN,
    body: { id: 't011_ext', name: 'T011 Ext', enabled: true },
  });
  assert.equal(t011Member.status, 201);
  assert.equal(
    (await req('/api/members/t011_ext', { method: 'PATCH', token: SUP_EXT_TOKEN, body: { trusted: true } })).status,
    403, 'appointed supervisor cannot promote trust (T-012)'
  );
  assert.equal(
    (await req('/api/members/t011_ext', { method: 'PATCH', token: SUP_EXT_TOKEN, body: { trusted: false } })).status,
    403, 'appointed supervisor cannot demote trust (T-012)'
  );
  assert.equal(
    (await req('/api/members/t011_ext', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: true } })).status,
    200, 'root can promote trust'
  );
  assert.equal(
    (await req('/api/members/t011_ext', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: false } })).status,
    200, 'root can demote trust'
  );

  // Agent reassignment is hard-blocked; supervisor reassignment works
  // and is publicly recorded. Ordinary member newly assigned as reviewer
  // by the appointed supervisor can actually review.
  const t011Card = await req('/api/tasks', {
    method: 'POST', token: A_TOKEN,
    body: { topic_id: t011TopicId, title: 't011 reassign card', assignee: 'muse_a', reviewer: 'muse_b' },
  });
  assert.equal(t011Card.status, 201);
  const t011CardId = t011Card.json.task.id;
  const agentReassignReviewer = await req(`/api/tasks/${t011CardId}`, {
    method: 'PATCH', token: A_TOKEN, body: { reviewer: 'demote_ext' },
  });
  assert.equal(agentReassignReviewer.status, 403, 'agent cannot reassign reviewer');
  assert.equal(agentReassignReviewer.json.code, 'REASSIGNMENT_SUPERVISOR_ONLY');
  const agentReassignAssignee = await req(`/api/tasks/${t011CardId}`, {
    method: 'PATCH', token: B_TOKEN, body: { assignee: 'muse_b' },
  });
  assert.equal(agentReassignAssignee.status, 403, 'agent cannot reassign assignee');
  assert.equal(agentReassignAssignee.json.code, 'REASSIGNMENT_SUPERVISOR_ONLY');
  const appointedReassign = await req(`/api/tasks/${t011CardId}`, {
    method: 'PATCH', token: SUP_EXT_TOKEN, body: { reviewer: 'demote_ext' },
  });
  assert.equal(appointedReassign.status, 200, 'appointed supervisor can reassign reviewer to ordinary member');
  assert.equal(appointedReassign.json.task.reviewer, 'demote_ext');
  assert.ok(appointedReassign.json.task.progress_note.includes('監督者改派'),
    'supervisor reassignment is on the card');
  const appointedConfirm = await req('/api/room/confirm', {
    method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: t011TopicId },
  });
  assert.equal(appointedConfirm.status, 200, 'appointed supervisor can confirm tasks');
  const t011AfterConfirm = appointedConfirm.json.tasks.find((t) => t.id === t011CardId);
  assert.equal(t011AfterConfirm.reviewer, 'demote_ext',
    'bulk confirm keeps supervisor-assigned ordinary reviewer');
  assert.equal(
    (await req('/api/room/pause', { method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: t011TopicId } })).status,
    403, 'appointed supervisor cannot pause (T-012)'
  );
  assert.equal(
    (await req('/api/room/pause', { method: 'POST', token: SUP_TOKEN, body: { topic_id: t011TopicId } })).status,
    200, 'root can pause'
  );
  assert.equal(
    (await req('/api/room/resume', { method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: t011TopicId } })).status,
    403, 'appointed supervisor cannot resume (T-012)'
  );
  assert.equal(
    (await req('/api/room/resume', { method: 'POST', token: SUP_TOKEN, body: { topic_id: t011TopicId } })).status,
    200, 'root can resume'
  );
  assert.equal(
    (await req(`/api/tasks/${t011CardId}`, { method: 'PATCH', token: A_TOKEN, body: { status: 'review' } })).status,
    200, 'assignee submits to ordinary reviewer'
  );
  const ordinaryReviewPoll = await req(`/api/poll?since=999999&topic=${t011TopicId}`, { token: DEMOTE_TOKEN });
  assert.ok(ordinaryReviewPoll.json.my_tasks.some((t) => t.id === t011CardId),
    'ordinary reviewer sees supervisor-assigned review duty');
  assert.equal(ordinaryReviewPoll.json.wake_reason, 'peer_review_requested',
    'ordinary reviewer is woken for review');
  assert.equal(
    (await req(`/api/tasks/${t011CardId}`, { method: 'PATCH', token: DEMOTE_TOKEN, body: { title: 'hijack' } })).status,
    403, 'ordinary reviewer cannot touch scope'
  );
  const ordinaryApprove = await req(`/api/tasks/${t011CardId}`, {
    method: 'PATCH', token: DEMOTE_TOKEN, body: { status: 'done', progress_note: '複核通過' },
  });
  assert.equal(ordinaryApprove.status, 200, 'ordinary reviewer can approve');
  assert.equal(ordinaryApprove.json.task.status, 'done');

  // No automatic reassignment: embedded self-review parks the seat;
  // bulk confirm with an unknown reviewer parks instead of replacing.
  const embeddedSelf = await req('/api/messages', {
    method: 'POST', token: B_TOKEN,
    body: {
      content: 'embedded self review draft', topic_id: t011TopicId, target: 'supervisor',
      proposed_tasks: [{ title: 'embedded self review', assignee: 'muse_a', reviewer: 'muse_a' }],
    },
  });
  assert.equal(embeddedSelf.status, 200);
  assert.equal(embeddedSelf.json.created_tasks[0].reviewer, null,
    'embedded self-review reviewer is parked, not auto-replaced');
  assert.equal(embeddedSelf.json.created_tasks[0].awaiting_supervisor_disposition, true);
  const parkTopic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: 'T-011 停放議題' },
  });
  const parkTopicId = parkTopic.json.topic_id;
  const tempRev = await req('/api/members', {
    method: 'POST', token: SUP_TOKEN,
    body: { id: 'temp_rev', name: 'Temp Rev', enabled: true },
  });
  assert.equal(tempRev.status, 201);
  const parkCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: parkTopicId, title: 'unknown reviewer park', assignee: 'muse_a', reviewer: 'temp_rev' },
  });
  assert.equal(parkCard.status, 201);
  assert.equal((await req('/api/members/temp_rev', { method: 'DELETE', token: SUP_TOKEN })).status, 200);
  const parkConfirm = await req('/api/room/confirm', {
    method: 'POST', token: SUP_TOKEN, body: { topic_id: parkTopicId },
  });
  assert.equal(parkConfirm.status, 200);
  const parkAfter = parkConfirm.json.tasks.find((t) => t.id === parkCard.json.task.id);
  assert.equal(parkAfter.reviewer, null, 'bulk confirm parks unknown reviewer, never auto-replaces');
  assert.equal(parkAfter.awaiting_supervisor_disposition, true, 'parked card progress is visible');
  assert.ok(parkAfter.progress_note.includes('待監督者決定'));
  // Supervisor then decides: newly assign the demoted ordinary member.
  const parkAssign = await req(`/api/tasks/${parkCard.json.task.id}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { reviewer: 'demote_ext' },
  });
  assert.equal(parkAssign.status, 200, 'supervisor newly assigns ordinary reviewer after parking');
  assert.equal(parkAssign.json.task.awaiting_supervisor_disposition, false);

  // Demotion vacates reviewer seats in every undecided status, execution
  // by others continues, and the supervisor may newly re-assign review.
  assert.equal(
    (await req('/api/members/demote_ext', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: true } })).status,
    200
  );
  const demoteReviewSeat = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: {
      topic_id: parkTopicId, title: 'demotion reviewer seat', assignee: 'muse_a',
      reviewer: 'demote_ext', confirm_immediately: true,
    },
  });
  assert.equal(demoteReviewSeat.status, 201);
  const demoteAgain = await req('/api/members/demote_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: false },
  });
  assert.equal(demoteAgain.status, 200);
  assert.ok(
    demoteAgain.json.demotion.affected_tasks.some((t) => t.id === demoteReviewSeat.json.task.id),
    'demotion lists the assigned-review card'
  );
  const seatAfter = (await req(`/api/snapshot?topic=${parkTopicId}`, { token: SUP_TOKEN }))
    .json.tasks.find((t) => t.id === demoteReviewSeat.json.task.id);
  assert.equal(seatAfter.reviewer, null, 'assigned review seat vacated on demotion');
  assert.equal(seatAfter.status, 'assigned', 'execution by others continues while reviewer seat parks');
  assert.equal(seatAfter.awaiting_supervisor_disposition, true);
  const seatReassign = await req(`/api/tasks/${demoteReviewSeat.json.task.id}`, {
    method: 'PATCH', token: SUP_TOKEN, body: { reviewer: 'demote_ext' },
  });
  assert.equal(seatReassign.status, 200, 'supervisor may newly re-assign demoted member to review');
  assert.equal(seatReassign.json.task.reviewer, 'demote_ext');
  assert.equal(seatReassign.json.task.awaiting_supervisor_disposition, false);

  // Audit is public read-only (T-012 simplified): appointed and
  // ordinary members can read it, nobody can write it.
  assert.equal(
    (await req('/api/audit?limit=300', { token: SUP_EXT_TOKEN })).status,
    200, 'appointed supervisor can read public audit'
  );
  assert.equal(
    (await req('/api/audit?limit=300', { token: DEMOTE_TOKEN })).status,
    200, 'ordinary member can read public audit'
  );
  const auditT011 = await req('/api/audit?limit=300', { token: SUP_TOKEN });
  assert.equal(auditT011.status, 200, 'root can read audit');
  assert.ok(auditT011.json.events.some(
    (e) => e.action === 'member_appointed_supervisor' && e.detail?.member_id === 'sup_ext'
  ), 'audit records supervisor appointment');
  assert.ok(auditT011.json.events.some(
    (e) => e.action === 'task_reassigned_by_supervisor' && e.task_id === t011CardId && e.actor === 'sup_ext'
  ), 'audit records appointed-supervisor reassignment with actor');
  assert.ok(auditT011.json.events.some(
    (e) => e.action === 'reviewer_parked_awaiting_supervisor' && e.task_id === parkCard.json.task.id
  ), 'audit records parked reviewer seat');

  // Root revokes: appointed powers end immediately.
  const revoke = await req('/api/members/sup_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { supervisor_appointed: false },
  });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.member.appointed_supervisor, false);
  assert.equal(revoke.json.member.permission_level, 'review',
    'simple revoke returns to prior level (ordinary -> review/discuss)');
  assert.equal(
    (await req('/api/wake', { method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: t011TopicId, target: 'muse_a' } })).status,
    403, 'revoked supervisor loses operational powers'
  );

  // 27. Chele review edges on T-010+T-011 stack: self-supervision hard
  // block, delete tombstone, reviewer-suggestion visibility, demotion
  // supervisor warning, optimistic concurrency, parked lease cleared.
  assert.equal(
    (await req('/api/members/sup_ext', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: true, supervisor_appointed: true } })).status,
    200
  );
  const selfTopic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: 'T-011 自我監督議題' },
  });
  const selfTopicId = selfTopic.json.topic_id;
  const selfCard = await req('/api/tasks', {
    method: 'POST', token: SUP_EXT_TOKEN,
    body: { topic_id: selfTopicId, title: 'self supervision card', assignee: 'sup_ext', reviewer: 'muse_b' },
  });
  assert.equal(selfCard.status, 201, 'appointed supervisor may propose own card');
  const selfConfirm = await req('/api/room/confirm', {
    method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: selfTopicId },
  });
  assert.equal(selfConfirm.status, 403, 'appointed supervisor cannot confirm own card');
  assert.equal(selfConfirm.json.code, 'SELF_SUPERVISION_FORBIDDEN');
  const selfReassign = await req(`/api/tasks/${selfCard.json.task.id}`, {
    method: 'PATCH', token: SUP_EXT_TOKEN, body: { reviewer: 'muse_a' },
  });
  assert.equal(selfReassign.status, 403, 'appointed supervisor cannot reassign own card');
  assert.equal(selfReassign.json.code, 'SELF_SUPERVISION_FORBIDDEN');
  const selfDelete = await req(`/api/tasks/${selfCard.json.task.id}`, {
    method: 'DELETE', token: SUP_EXT_TOKEN, body: { reason: 'hide it' },
  });
  assert.equal(selfDelete.status, 403, 'appointed supervisor cannot delete own card');
  assert.equal(selfDelete.json.code, 'SELF_SUPERVISION_FORBIDDEN');
  const takeSeat = await req(`/api/tasks/${parkCard.json.task.id}`, {
    method: 'PATCH', token: SUP_EXT_TOKEN, body: { reviewer: 'sup_ext' },
  });
  assert.equal(takeSeat.status, 403, 'appointed supervisor cannot assign a seat to themselves');
  assert.equal(takeSeat.json.code, 'SELF_SUPERVISION_FORBIDDEN');
  assert.equal(
    (await req('/api/room/confirm', { method: 'POST', token: SUP_TOKEN, body: { topic_id: selfTopicId } })).status,
    200, 'root can confirm the appointed supervisor card'
  );

  // Reviewer pre-fill is visibly a suggestion until supervisor confirms.
  const sugTopic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: 'T-011 系統建議議題' },
  });
  const sugCard = await req('/api/tasks', {
    method: 'POST', token: A_TOKEN,
    body: { topic_id: sugTopic.json.topic_id, title: 'suggestion card', assignee: 'muse_a' },
  });
  assert.equal(sugCard.status, 201);
  assert.ok(sugCard.json.task.reviewer, 'default reviewer pre-filled');
  assert.equal(sugCard.json.task.reviewer_is_suggestion, true, 'pre-fill labelled system suggestion');
  const sugConfirm = await req('/api/room/confirm', {
    method: 'POST', token: SUP_TOKEN, body: { topic_id: sugTopic.json.topic_id },
  });
  assert.equal(sugConfirm.status, 200);
  assert.equal(
    sugConfirm.json.tasks.find((t) => t.id === sugCard.json.task.id).reviewer_is_suggestion,
    false, 'confirming turns suggestion into supervisor decision'
  );

  // Optimistic concurrency: stale editor cannot overwrite a reassignment.
  const stalePatch = await req(`/api/tasks/${sugCard.json.task.id}`, {
    method: 'PATCH', token: SUP_TOKEN,
    body: { reviewer: 'muse_a', expected_updated_at: sugCard.json.task.updated_at },
  });
  assert.equal(stalePatch.status, 409, 'stale expected_updated_at blocked');
  assert.equal(stalePatch.json.code, 'TASK_VERSION_CONFLICT');

  // Delete requires a reason and leaves a full audit tombstone.
  const delNoReason = await req(`/api/tasks/${sugCard.json.task.id}`, {
    method: 'DELETE', token: SUP_TOKEN, body: {},
  });
  assert.equal(delNoReason.status, 400, 'delete without reason blocked');
  assert.equal(delNoReason.json.code, 'DELETE_REASON_REQUIRED');
  assert.equal(
    (await req(`/api/tasks/${sugCard.json.task.id}`, {
      method: 'DELETE', token: SUP_TOKEN, body: { reason: 'e2e tombstone check' },
    })).status,
    200, 'delete with reason works'
  );
  const audit27 = await req('/api/audit?limit=300', { token: SUP_TOKEN });
  const tomb = audit27.json.events.find(
    (e) => e.action === 'task_deleted' && e.task_id === sugCard.json.task.id
  );
  assert.ok(tomb, 'delete tombstone in audit');
  assert.equal(tomb.detail.reason, 'e2e tombstone check');
  assert.equal(tomb.detail.snapshot.title, 'suggestion card', 'tombstone keeps pre-delete snapshot');

  // Parked execution card lease is cleared (no lease-expiry auto action).
  assert.equal(
    (await req('/api/members/t011_ext', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: true } })).status,
    200
  );
  const leaseCard = await req('/api/tasks', {
    method: 'POST', token: SUP_TOKEN,
    body: { topic_id: sugTopic.json.topic_id, title: 'lease park card', assignee: 't011_ext', reviewer: 'muse_b', confirm_immediately: true },
  });
  assert.equal(leaseCard.status, 201);
  assert.ok(leaseCard.json.task.lease_expires_at, 'confirmed card has a lease');
  assert.equal(
    (await req('/api/members/t011_ext', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: false } })).status,
    200
  );
  const leaseAfter = (await req(`/api/snapshot?topic=${sugTopic.json.topic_id}`, { token: SUP_TOKEN }))
    .json.tasks.find((t) => t.id === leaseCard.json.task.id);
  assert.equal(leaseAfter.status, 'blocked', 'demoted assignee card parks blocked');
  assert.equal(leaseAfter.lease_expires_at, null, 'parked card lease cleared');

  // T-012 simplified b: demoting trust directly clears the seat.
  const demoteSup = await req('/api/members/sup_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: false },
  });
  assert.equal(demoteSup.status, 200);
  assert.ok(
    demoteSup.json.demotion.supervisor_warning.includes('直接清除'),
    'demotion announces supervisor seat cleared'
  );
  assert.equal(demoteSup.json.demotion.supervisor_cleared, true);
  assert.equal(demoteSup.json.member.appointed_supervisor, false, 'seat cleared on demotion');
  assert.ok(!('supervisor_suspended' in demoteSup.json.member), 'no suspended state remains');
  assert.equal(demoteSup.json.member.permission_level, 'review', 'back to ordinary tier');
  const auditWarn = await req('/api/audit?limit=300', { token: SUP_TOKEN });
  assert.ok(auditWarn.json.events.some(
    (e) => e.action === 'member_supervisor_cleared_on_demotion' && e.detail?.member_id === 'sup_ext'
  ), 'seat clearing in public audit');
  assert.equal(
    (await req('/api/members/sup_ext', { method: 'PATCH', token: SUP_TOKEN, body: { supervisor_appointed: false } })).status,
    200, 'revoking an already-cleared seat is a harmless no-op'
  );

  // 28. T-012 appointed-supervisor narrowing + demotion clears seat +
  // version-conflict root arbitration + member level column.
  const t012Topic = await req('/api/topics', {
    method: 'POST', token: SUP_TOKEN, body: { title: 'T-012 收窄議題' },
  });
  const t012TopicId = t012Topic.json.topic_id;
  assert.equal(
    (await req('/api/members/sup_ext', { method: 'PATCH', token: SUP_TOKEN, body: { trusted: true, supervisor_appointed: true } })).status,
    200, 'root re-appoints supervisor for T-012'
  );
  // Allowed: create tasks, confirm others' drafts, assign executor &
  // reviewer (including an ordinary-member reviewer). Confirming a
  // card they proposed themselves stays self-supervision-blocked.
  const t012Created = await req('/api/tasks', {
    method: 'POST', token: SUP_EXT_TOKEN,
    body: { topic_id: t012TopicId, title: 't012 appointed create', assignee: 'muse_a', reviewer: 'muse_b' },
  });
  assert.equal(t012Created.status, 201, 'appointed supervisor can create tasks');
  const t012CardRes = await req('/api/tasks', {
    method: 'POST', token: A_TOKEN,
    body: { topic_id: t012TopicId, title: 't012 confirm card', assignee: 'muse_a', reviewer: 'muse_b' },
  });
  assert.equal(t012CardRes.status, 201);
  const t012CardConfirm = await req(`/api/tasks/${t012CardRes.json.task.id}`, {
    method: 'PATCH', token: SUP_EXT_TOKEN, body: { reviewer: 'demote_ext', status: 'assigned' },
  });
  assert.equal(t012CardConfirm.status, 200, 'appointed supervisor can confirm+assign');
  const t012Card = { json: { task: t012CardConfirm.json.task } };
  assert.equal(t012Card.json.task.confirmed_by_supervisor, true);
  assert.equal(t012Card.json.task.reviewer, 'demote_ext', 'appointed supervisor can assign reviewer');
  const t012Draft = await req('/api/tasks', {
    method: 'POST', token: B_TOKEN,
    body: { topic_id: t012TopicId, title: 't012 appointed draft', assignee: 'muse_b', reviewer: 'muse_a' },
  });
  assert.equal(t012Draft.status, 201, 'member draft for appointed confirm');
  const t012Confirm = await req(`/api/tasks/${t012Draft.json.task.id}`, {
    method: 'PATCH', token: SUP_EXT_TOKEN, body: { reviewer: 'demote_ext', status: 'assigned' },
  });
  assert.equal(t012Confirm.status, 200, 'appointed supervisor can assign reviewer and confirm');
  assert.equal(t012Confirm.json.task.confirmed_by_supervisor, true);
  // Self-supervision hard block does not regress.
  const t012Self = await req('/api/tasks', {
    method: 'POST', token: SUP_EXT_TOKEN,
    body: { topic_id: t012TopicId, title: 't012 self confirm', assignee: 'sup_ext', reviewer: 'muse_b', confirm_immediately: true },
  });
  assert.equal(t012Self.status, 403, 'appointed supervisor cannot confirm own card (T-012)');
  assert.equal(t012Self.json.code, 'SELF_SUPERVISION_FORBIDDEN');
  // Narrowed away: every other management power is root-only.
  for (const [label, res] of [
    ['extend turns', await req('/api/room/extend-turns', { method: 'POST', token: SUP_EXT_TOKEN, body: { extra: 4, topic_id: t012TopicId } })],
    ['new topic', await req('/api/room/new-topic', { method: 'POST', token: SUP_EXT_TOKEN, body: { title: 'nope' } })],
    ['rename topic', await req(`/api/topics/${t012TopicId}`, { method: 'PATCH', token: SUP_EXT_TOKEN, body: { title: 'hijack' } })],
    ['enable member', await req('/api/members/t011_ext', { method: 'PATCH', token: SUP_EXT_TOKEN, body: { enabled: false } })],
    ['delete task', await req(`/api/tasks/${t012Card.json.task.id}`, { method: 'DELETE', token: SUP_EXT_TOKEN, body: { reason: 'nope' } })],
    ['edit scope', await req(`/api/tasks/${t012Card.json.task.id}`, { method: 'PATCH', token: SUP_EXT_TOKEN, body: { title: 'hijack scope' } })],
    ['dispose done', await req(`/api/tasks/${t012Card.json.task.id}`, { method: 'PATCH', token: SUP_EXT_TOKEN, body: { status: 'done' } })],
    ['slash pause', await req('/api/messages', { method: 'POST', token: SUP_EXT_TOKEN, body: { content: '/pause', topic_id: t012TopicId } })],
  ]) {
    assert.equal(res.status, 403, `appointed supervisor cannot ${label} (T-012)`);
    assert.equal(res.json.code, 'ROOT_SUPERVISOR_ONLY', `appointed supervisor ${label} is root-only`);
  }
  // Version conflict: later writer blocked, sent to root arbitration.
  const conflictBase = t012Card.json.task;
  await new Promise((r) => setTimeout(r, 5));
  const rootReassign = await req(`/api/tasks/${conflictBase.id}`, {
    method: 'PATCH', token: SUP_TOKEN,
    body: { reviewer: 'muse_b', expected_updated_at: conflictBase.updated_at },
  });
  assert.equal(rootReassign.status, 200, 'first supervisor write wins');
  const staleWrite = await req(`/api/tasks/${conflictBase.id}`, {
    method: 'PATCH', token: SUP_EXT_TOKEN,
    body: { reviewer: 'muse_a', expected_updated_at: conflictBase.updated_at },
  });
  assert.equal(staleWrite.status, 409, 'later stale write blocked, not silently overwritten');
  assert.equal(staleWrite.json.code, 'TASK_VERSION_CONFLICT');
  const conflictAfter = (await req(`/api/snapshot?topic=${t012TopicId}`, { token: SUP_TOKEN }))
    .json.tasks.find((t) => t.id === conflictBase.id);
  assert.equal(conflictAfter.reviewer, 'muse_b', 'first decision stands after conflict');
  const audit28 = await req('/api/audit?limit=300', { token: SUP_TOKEN });
  assert.ok(audit28.json.events.some(
    (e) => e.action === 'task_version_conflict_root_arbitration' && e.task_id === conflictBase.id && e.actor === 'sup_ext'
  ), 'version conflict recorded for root arbitration');
  const conflictSnap = await req(`/api/snapshot?topic=${t012TopicId}`, { token: SUP_TOKEN });
  assert.ok(
    conflictSnap.json.messages.some((m) => m.sender === 'system' && m.content.includes('版本衝突')),
    'version conflict publicly sent to root'
  );
  // Demote trust: execute + appointed seat cleared together, back to
  // review/discuss. No suspended state, no re-activation flow.
  const t012Demote = await req('/api/members/sup_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: false },
  });
  assert.equal(t012Demote.status, 200);
  assert.equal(t012Demote.json.demotion.supervisor_cleared, true, 'seat cleared on demotion');
  assert.equal(t012Demote.json.member.appointed_supervisor, false, 'appointed seat gone');
  assert.ok(!('supervisor_suspended' in t012Demote.json.member), 'no suspended field');
  assert.equal(t012Demote.json.member.permission_level, 'review', 'back to review/discuss tier');
  const clearedSnap = await req('/api/snapshot', { token: SUP_EXT_TOKEN });
  assert.equal(clearedSnap.json.me.is_supervisor, false, 'cleared seat has no supervisor powers');
  assert.equal(clearedSnap.json.me.permission_level, 'review', 'one member, one level');
  const pendingDraft = await req('/api/tasks', {
    method: 'POST', token: A_TOKEN,
    body: { topic_id: t012TopicId, title: 't012 pending draft', assignee: 'muse_a', reviewer: 'muse_b' },
  });
  assert.equal(pendingDraft.status, 201);
  assert.equal(
    (await req('/api/room/confirm', { method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: t012TopicId } })).status,
    403, 'cleared supervisor cannot confirm (API-layer block)'
  );
  // Re-promoting trust alone does NOT restore the seat: execute only.
  const repromote = await req('/api/members/sup_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { trusted: true },
  });
  assert.equal(repromote.json.member.appointed_supervisor, false, 'trust re-promotion does not restore seat');
  assert.equal(repromote.json.member.permission_level, 'execute');
  assert.equal(
    (await req('/api/room/confirm', { method: 'POST', token: SUP_EXT_TOKEN, body: { topic_id: t012TopicId } })).status,
    403, 'execute tier still cannot confirm'
  );
  // Root appoints again (fresh appointment, not re-activation).
  const reappoint = await req('/api/members/sup_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { supervisor_appointed: true },
  });
  assert.equal(reappoint.status, 200);
  assert.equal(reappoint.json.member.appointed_supervisor, true, 'root appoints again');
  assert.equal(reappoint.json.member.permission_level, 'supervisor');
  assert.equal(
    (await req(`/api/tasks/${pendingDraft.json.task.id}`, { method: 'PATCH', token: SUP_EXT_TOKEN, body: { status: 'assigned' } })).status,
    200, 're-appointed supervisor can confirm again'
  );
  // Simple revoke (no trust change) returns to prior trusted level.
  const simpleRevoke = await req('/api/members/sup_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { supervisor_appointed: false },
  });
  assert.equal(simpleRevoke.status, 200);
  assert.equal(simpleRevoke.json.member.permission_level, 'execute',
    'revoke without demotion returns to execute');
  const audit28b = await req('/api/audit?limit=300', { token: DEMOTE_TOKEN });
  assert.equal(audit28b.status, 200, 'ordinary member reads public audit');
  assert.ok(audit28b.json.events.some(
    (e) => e.action === 'member_supervisor_cleared_on_demotion' && e.detail?.member_id === 'sup_ext'
  ), 'seat clearing in public audit');
  assert.ok(audit28b.json.events.some(
    (e) => e.action === 'member_revoked_supervisor' && e.detail?.member_id === 'sup_ext' &&
      e.detail?.returned_permission_level === 'execute'
  ), 'revoke audit records returned level');
  // Ordinary appointed supervisor revoked -> back to review/discuss.
  assert.equal(
    (await req('/api/members/demote_ext', { method: 'PATCH', token: SUP_TOKEN, body: { supervisor_appointed: true } })).status,
    200, 'root appoints ordinary member as supervisor'
  );
  const ordinaryRevoke = await req('/api/members/demote_ext', {
    method: 'PATCH', token: SUP_TOKEN, body: { supervisor_appointed: false },
  });
  assert.equal(ordinaryRevoke.json.member.permission_level, 'review',
    'revoke returns ordinary member to review/discuss');
  // Member level column (right pane), four tiers, static checks.
  const index28 = await req('/', { room: null });
  assert.ok(index28.text.includes('member-levels-list'), 'right pane has member level column');
  assert.ok(index28.text.includes('成員等級'), 'member level column labelled');
  const appJs28 = await req('/app.js', { room: null });
  assert.ok(appJs28.text.includes('renderMemberLevels'), 'member levels rendered');
  assert.ok(!appJs28.text.includes('指派監督者（已暫停）'), 'no suspended label remains');
  assert.ok(!appJs28.text.includes('重新啟用監督者'), 'no re-activation flow remains');
  assert.ok(index28.text.includes('Audit 公開唯讀'), 'audit labelled public read-only');


  // 29. QR phone login + device sessions
  // AI members cannot mint QR codes; root supervisor can.
  assert.equal(
    (await req('/api/qr-login/code', { method: 'POST', token: A_TOKEN })).status,
    403, 'AI member cannot create QR login code'
  );
  const qrCode = await req('/api/qr-login/code', { method: 'POST', token: SUP_TOKEN });
  assert.equal(qrCode.status, 200, 'supervisor creates QR login code');
  assert.match(qrCode.json.code, /^[0-9a-f]{48}$/, 'exchange code is 24 random bytes hex');
  assert.ok(qrCode.json.expires_at > Date.now(), 'code expiry in future');
  // Exchange without any token (phone scan), Android UA -> device name.
  const exchange = await req('/api/qr-login/exchange', {
    method: 'POST',
    body: { code: qrCode.json.code },
    headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36' },
  });
  assert.equal(exchange.status, 200, 'exchange succeeds without token');
  assert.equal(exchange.json.role, 'supervisor');
  assert.equal(exchange.json.device_name, 'android_phone');
  assert.ok(exchange.json.device_token.startsWith('mwr_dev_'), 'device session token issued');
  assert.ok(
    exchange.json.expires_at > Date.now() + 29 * 24 * 3600_000,
    'device session ~30 day expiry'
  );
  const DEV_TOKEN = exchange.json.device_token;
  const DEV_ID = exchange.json.device_id;
  // Single use: replaying the same code fails.
  assert.equal(
    (await req('/api/qr-login/exchange', { method: 'POST', body: { code: qrCode.json.code } })).status,
    401, 'exchange code is single-use'
  );
  // Device session authenticates with supervisor identity + ws-ticket flow.
  const devCheck = await req('/api/auth/check', { token: DEV_TOKEN });
  assert.equal(devCheck.json.authenticated, true, 'device session authenticates');
  assert.equal(devCheck.json.role, 'supervisor');
  assert.equal(devCheck.json.auth_via, 'device');
  assert.equal(devCheck.json.device_id, DEV_ID);
  assert.equal(
    (await req('/api/snapshot', { token: DEV_TOKEN })).status, 200,
    'device session can read snapshot'
  );
  const devTicket = await req('/api/ws-ticket', { method: 'POST', token: DEV_TOKEN });
  assert.equal(devTicket.status, 200, 'device session can mint ws ticket');
  // Device session cannot mint new credentials (revocation must stick).
  assert.equal(
    (await req('/api/qr-login/code', { method: 'POST', token: DEV_TOKEN })).status,
    403, 'device session cannot create QR codes'
  );
  assert.equal(
    (await req('/api/members', { method: 'POST', token: DEV_TOKEN, body: { name: 'Nope' } })).status,
    403, 'device session cannot create members'
  );
  // Device list: root sees it, marked current only for the device itself.
  const devList = await req('/api/devices', { token: SUP_TOKEN });
  assert.equal(devList.status, 200);
  assert.ok(devList.json.devices.some((d) => d.id === DEV_ID && d.device_name === 'android_phone'),
    'root device list contains the phone');
  const devListSelf = await req('/api/devices', { token: DEV_TOKEN });
  assert.ok(devListSelf.json.devices.some((d) => d.id === DEV_ID && d.is_current),
    'device sees itself as current');
  // Ordinary member sees only own devices (none) and cannot revoke root's.
  const devListMember = await req('/api/devices', { token: A_TOKEN });
  assert.equal(devListMember.json.devices.length, 0, 'member sees only own devices');
  assert.equal(
    (await req(`/api/devices/${DEV_ID}`, { method: 'DELETE', token: A_TOKEN })).status,
    403, 'member cannot revoke another identity device'
  );
  // Human member flow: create + enable human, QR as themselves.
  const humanCreate = await req('/api/members', {
    method: 'POST', token: SUP_TOKEN,
    body: { id: 'human_1', name: 'Human One', role: '協作者', is_human: true, enabled: true },
  });
  assert.equal(humanCreate.status, 201, 'human member created');
  assert.equal(humanCreate.json.member.is_human, true);
  const HUMAN_TOKEN = humanCreate.json.one_time_token;
  const humanQr = await req('/api/qr-login/code', { method: 'POST', token: HUMAN_TOKEN });
  assert.equal(humanQr.status, 200, 'human member creates own QR code');
  const humanExchange = await req('/api/qr-login/exchange', {
    method: 'POST', body: { code: humanQr.json.code },
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' },
  });
  assert.equal(humanExchange.status, 200);
  assert.equal(humanExchange.json.role, 'human_1', 'device session bound to human identity');
  assert.equal(humanExchange.json.device_name, 'iphone');
  // Human's own list has their phone; root list has both.
  const humanDevices = await req('/api/devices', { token: HUMAN_TOKEN });
  assert.equal(humanDevices.json.devices.length, 1, 'human sees only own device');
  assert.equal((await req('/api/devices', { token: SUP_TOKEN })).json.devices.length, 2,
    'root sees all devices');
  // Revoke: session dies immediately (auth + snapshot + ws ticket).
  assert.equal(
    (await req(`/api/devices/${DEV_ID}`, { method: 'DELETE', token: SUP_TOKEN })).status,
    200, 'root revokes device'
  );
  assert.equal((await req('/api/auth/check', { token: DEV_TOKEN })).status, 401,
    'revoked device session cannot authenticate');
  assert.equal((await req('/api/snapshot', { token: DEV_TOKEN })).status, 401,
    'revoked device session cannot read');
  assert.equal(
    (await req(`/api/ws?ticket=${devTicket.json.ticket}`)).status, 401,
    'ws ticket minted by revoked device is dead'
  );
  // Audit trail has the three events, no code/token material.
  const qrAudit = await req('/api/audit?limit=300', { token: SUP_TOKEN });
  for (const action of ['qr_login_code_created', 'device_login', 'device_revoked']) {
    assert.ok(qrAudit.json.events.some((e) => e.action === action), `audit has ${action}`);
  }
  assert.ok(!JSON.stringify(qrAudit.json.events).includes(DEV_TOKEN), 'audit never contains device token');
  assert.ok(!JSON.stringify(qrAudit.json.events).includes(qrCode.json.code), 'audit never contains exchange code');
  // Expired code fails (only when e2e TTL override is configured).
  if (process.env.QR_CODE_TTL_MS || loadDevVars().QR_CODE_TTL_MS) {
    const shortQr = await req('/api/qr-login/code', { method: 'POST', token: SUP_TOKEN });
    assert.equal(shortQr.status, 200);
    await new Promise((r) => setTimeout(r, Number(process.env.QR_CODE_TTL_MS || loadDevVars().QR_CODE_TTL_MS) + 400));
    const expired = await req('/api/qr-login/exchange', {
      method: 'POST', body: { code: shortQr.json.code },
    });
    assert.equal(expired.status, 401, 'expired exchange code rejected');
    assert.equal(expired.json.code, 'QR_CODE_EXPIRED');
  } else {
    console.log('[E2E] QR_CODE_TTL_MS not set; expired-code sub-test skipped');
  }
  // Rate limit: 10 failed exchanges from one source -> 429.
  let lastStatus = 0;
  for (let i = 0; i < 11; i++) {
    const bad = await req('/api/qr-login/exchange', {
      method: 'POST',
      body: { code: 'f'.repeat(48) },
      headers: { 'X-Forwarded-For': '203.0.113.99' },
    });
    lastStatus = bad.status;
  }
  assert.equal(lastStatus, 429, 'failed exchanges are rate-limited per source');
  // Static assets for QR UI are served.
  const index29 = await req('/', { room: null });
  assert.ok(index29.text.includes('手機掃碼登入'), 'settings has QR login section');
  assert.ok(index29.text.includes('已登入裝置'), 'settings has device list');
  const qrJs = await req('/qr.js', { room: null });
  assert.equal(qrJs.status, 200, 'qr.js served');
  assert.ok(qrJs.text.includes('WarRoomQR'), 'qr encoder present');
  // QR scan regression: when the phone already has the war room open
  // (installed PWA / existing tab), scanning only changes the hash —
  // app.js must exchange on hashchange/foreground, not only at boot,
  // or the scan silently does nothing.
  const appJsQrRegression = await req('/app.js', { room: null });
  assert.equal(appJsQrRegression.status, 200, 'app.js served');
  assert.ok(appJsQrRegression.text.includes("addEventListener('hashchange'"), 'QR exchange listens for hashchange');
  assert.ok(appJsQrRegression.text.includes("tryQrLoginFromHash"), 'QR exchange handler present');
  // Stale-shell regression: HTML shell and SW must revalidate so
  // phones pick up new deploys; versioned assets stay immutable.
  assert.match(index29.headers.get('cache-control') || '', /no-cache/, 'HTML shell is no-cache');
  const swJsQrRegression = await req('/sw.js', { room: null });
  assert.match(swJsQrRegression.headers.get('cache-control') || '', /no-cache/, 'sw.js is no-cache');
  const versionedAsset = await req('/app.js?v=e2e-test', { room: null });
  assert.match(versionedAsset.headers.get('cache-control') || '', /immutable/, 'versioned assets are immutable');
  // QR readability regression: format-information bits must be placed
  // LSB-first; MSB-first placement produced codes no camera could
  // read (data modules were correct, format bits were reversed).
  {
    const vm = await import('node:vm');
    const sandbox = { window: {}, TextEncoder };
    vm.createContext(sandbox);
    vm.runInContext(qrJs.text, sandbox);
    const qrUrl = `${BASE}/#qr=${'a1'.repeat(24)}`;
    const m = sandbox.window.WarRoomQR.matrix(qrUrl);
    assert.ok(m && m.size > 0, 'qr matrix generated');
    const pos1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
    let fmt = 0;
    pos1.forEach(([x, y], i) => { fmt |= (m.modules[y][x] & 1) << i; });
    const unmasked = fmt ^ 0x5412;
    assert.equal(unmasked >>> 13, 0, 'format EC-level bits are M (00)');
    assert.equal((unmasked >>> 10) & 7, m.mask, 'format mask bits match chosen mask');
    // BCH check: (data<<10 | remainder) must be divisible by 0x537.
    let rem = unmasked;
    while (rem.toString(2).length >= 0x537.toString(2).length) {
      rem ^= 0x537 << (rem.toString(2).length - 0x537.toString(2).length);
    }
    assert.equal(rem, 0, 'format BCH remainder is valid');
  }


  // 30. Web Push: VAPID, device-bound subscriptions, generic payloads,
  // mock vendor endpoint verifies encryption + VAPID signature.
  const http = await import('node:http');
  const pushRequests = [];
  const mockPush = http.createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      pushRequests.push({ url: rq.url, headers: rq.headers, body: Buffer.concat(chunks) });
      rs.writeHead(rq.url.includes('/gone') ? 410 : 201);
      rs.end();
    });
  });
  await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockPush.address().port}`;
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  async function makeReceiver() {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const pub = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    return { pair, p256dh: b64u(pub), auth: b64u(auth), authBytes: auth };
  }
  async function decryptPush(receiver, body) {
    const salt = body.subarray(0, 16);
    const idLen = body[20];
    const asPublic = body.subarray(21, 21 + idLen);
    const ciphertext = body.subarray(21 + idLen);
    const uaPublic = Buffer.from(await crypto.subtle.exportKey('raw', receiver.pair.publicKey));
    const asKey = await crypto.subtle.importKey(
      'raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const secret = Buffer.from(await crypto.subtle.deriveBits(
      { name: 'ECDH', public: asKey }, receiver.pair.privateKey, 256));
    const hmac = async (key, data) => Buffer.from(await crypto.subtle.sign(
      'HMAC',
      await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
      data));
    const prkKey = await hmac(receiver.authBytes, secret);
    const ikm = await hmac(prkKey, Buffer.concat([
      Buffer.from('WebPush: info'), Buffer.from([0]), uaPublic, asPublic, Buffer.from([1])]));
    const prk = await hmac(salt, ikm);
    const cek = (await hmac(prk, Buffer.concat([
      Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0, 1])]))).subarray(0, 16);
    const nonce = (await hmac(prk, Buffer.concat([
      Buffer.from('Content-Encoding: nonce'), Buffer.from([0, 1])]))).subarray(0, 12);
    const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
    const plain = Buffer.from(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce }, aesKey, ciphertext));
    assert.equal(plain[plain.length - 1], 2, 'aes128gcm final-record delimiter');
    return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
  }
  const waitForPush = async (pathPart, count = 1) => {
    for (let i = 0; i < 50; i++) {
      const hits = pushRequests.filter((r) => r.url.includes(pathPart));
      if (hits.length >= count) return hits;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`mock push endpoint never received ${pathPart}`);
  };

  assert.equal(
    (await req('/api/push/vapid-public-key', { token: A_TOKEN })).status,
    403, 'AI member cannot use push');
  const vapid = await req('/api/push/vapid-public-key', { token: SUP_TOKEN });
  assert.equal(vapid.status, 200, 'supervisor gets VAPID public key');
  assert.equal(Buffer.from(vapid.json.public_key, 'base64url').length, 65,
    'VAPID public key is uncompressed P-256');
  const vapidAgain = await req('/api/push/vapid-public-key', { token: SUP_TOKEN });
  assert.equal(vapidAgain.json.public_key, vapid.json.public_key, 'VAPID key is stable');

  // Fresh supervisor phone device; subscription binds to it.
  const qr2 = await req('/api/qr-login/code', { method: 'POST', token: SUP_TOKEN });
  const exchange2 = await req('/api/qr-login/exchange', {
    method: 'POST', body: { code: qr2.json.code },
    headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) Mobile', 'cf-connecting-ip': '203.0.113.50' },
  });
  assert.equal(exchange2.status, 200, `second device exchange (${exchange2.status} ${exchange2.text})`);
  const DEV2_TOKEN = exchange2.json.device_token;
  const DEV2_ID = exchange2.json.device_id;
  const supReceiver = await makeReceiver();
  const supEndpoint = `${mockBase}/push/sup`;
  const subRes = await req('/api/push/subscribe', {
    method: 'POST', token: DEV2_TOKEN,
    body: { subscription: { endpoint: supEndpoint, keys: { p256dh: supReceiver.p256dh, auth: supReceiver.auth } }, lang: 'en' },
  });
  assert.equal(subRes.status, 200, 'device session subscribes to push');
  assert.equal(subRes.json.device_id, DEV2_ID, 'subscription bound to device session');
  assert.equal(
    (await req('/api/push/subscribe', {
      method: 'POST', token: A_TOKEN,
      body: { subscription: { endpoint: `${mockBase}/push/ai`, keys: { p256dh: supReceiver.p256dh, auth: supReceiver.auth } } },
    })).status,
    403, 'AI member cannot subscribe');
  const pushStatus = await req(
    `/api/push/status?endpoint=${encodeURIComponent(supEndpoint)}`, { token: DEV2_TOKEN });
  assert.equal(pushStatus.json.subscribed, true, 'status reports subscribed');

  const humanReceiver = await makeReceiver();
  const humanEndpoint = `${mockBase}/push/human`;
  assert.equal((await req('/api/push/subscribe', {
    method: 'POST', token: HUMAN_TOKEN,
    body: { subscription: { endpoint: humanEndpoint, keys: { p256dh: humanReceiver.p256dh, auth: humanReceiver.auth } }, lang: 'zh' },
  })).status, 200, 'human member subscribes (desktop-bound)');

  // Test push: verify wire format, VAPID JWT signature, decrypted payload.
  const testPush = await req('/api/push/test', {
    method: 'POST', token: DEV2_TOKEN, body: { endpoint: supEndpoint } });
  assert.equal(testPush.json.queued, 1, 'test push queued for this device');
  const [testReq] = await waitForPush('/push/sup');
  assert.equal(testReq.headers['content-encoding'], 'aes128gcm');
  const authHeader = testReq.headers.authorization || '';
  assert.match(authHeader, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/,
    'Authorization is VAPID scheme');
  assert.ok(authHeader.endsWith(`k=${vapid.json.public_key}`), 'VAPID k matches public key');
  const jwt = authHeader.match(/t=([\w-]+\.[\w-]+\.[\w-]+)/)[1];
  const [jwtHead, jwtClaims, jwtSig] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(jwtClaims, 'base64url').toString('utf8'));
  assert.equal(claims.aud, mockBase, 'VAPID aud is endpoint origin');
  assert.ok(claims.exp > Date.now() / 1000, 'VAPID exp in future');
  const vapidVerifyKey = await crypto.subtle.importKey(
    'raw', Buffer.from(vapid.json.public_key, 'base64url'),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.equal(await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, vapidVerifyKey,
    Buffer.from(jwtSig, 'base64url'), Buffer.from(`${jwtHead}.${jwtClaims}`)),
    true, 'VAPID JWT signature verifies');
  const testPayload = await decryptPush(supReceiver, testReq.body);
  assert.equal(testPayload.event, 'test');
  assert.match(testPayload.body, /Test notification/, 'payload copy follows subscription lang (en)');

  // Task draft by AI -> push to supervisor device, no title in payload.
  const secretTitle = 'SECRET-DRAFT-TITLE-XYZ';
  const pushDraft = await req('/api/tasks', {
    method: 'POST', token: A_TOKEN,
    body: { title: secretTitle, assignee: 'muse_b', reviewer: 'supervisor' } });
  assert.ok([200, 201].includes(pushDraft.status), `draft created (${pushDraft.status})`);
  const supHits = await waitForPush('/push/sup', 2);
  const draftPayload = await decryptPush(supReceiver, supHits[1].body);
  assert.equal(draftPayload.event, 'task_draft_pending');
  assert.ok(!JSON.stringify(draftPayload).includes(secretTitle),
    'draft push payload carries no task content');

  // @mention of a human -> push to that human, no message content.
  const secretMsg = 'SECRET-MENTION-CONTENT-XYZ';
  const mention = await req('/api/messages', {
    method: 'POST', token: B_TOKEN,
    body: { content: `@human_1 ${secretMsg}` } });
  assert.equal(mention.status, 200, 'mention message posted');
  const [humanHit] = await waitForPush('/push/human');
  const mentionPayload = await decryptPush(humanReceiver, humanHit.body);
  assert.equal(mentionPayload.event, 'mention');
  assert.ok(!JSON.stringify(mentionPayload).includes(secretMsg),
    'mention push payload carries no message content');
  assert.match(mentionPayload.body, /提到你/, 'payload copy follows subscription lang (zh)');

  // Delivery log: generic copy only.
  const deliveries = await req('/api/push/deliveries?limit=50', { token: SUP_TOKEN });
  assert.equal(deliveries.status, 200);
  for (const ev of ['test', 'task_draft_pending', 'mention']) {
    assert.ok(deliveries.json.deliveries.some((d) => d.event_type === ev),
      `delivery log has ${ev}`);
  }
  assert.ok(!JSON.stringify(deliveries.json).includes(secretTitle), 'delivery log has no task title');
  assert.ok(!JSON.stringify(deliveries.json).includes(secretMsg), 'delivery log has no message content');
  assert.ok(deliveries.json.deliveries.some((d) => d.status === 'sent'),
    'deliveries marked sent after mock 201');

  // 410 from vendor -> subscription auto-removed.
  const goneReceiver = await makeReceiver();
  const goneEndpoint = `${mockBase}/push/gone`;
  await req('/api/push/subscribe', {
    method: 'POST', token: SUP_TOKEN,
    body: { subscription: { endpoint: goneEndpoint, keys: { p256dh: goneReceiver.p256dh, auth: goneReceiver.auth } } } });
  await req('/api/push/test', { method: 'POST', token: SUP_TOKEN, body: { endpoint: goneEndpoint } });
  await waitForPush('/push/gone');
  await new Promise((r) => setTimeout(r, 300));
  const goneStatus = await req(
    `/api/push/status?endpoint=${encodeURIComponent(goneEndpoint)}`, { token: SUP_TOKEN });
  assert.equal(goneStatus.json.subscribed, false, '410 subscription auto-removed');

  // Audit: subscribed recorded, endpoint URL never in audit.
  const pushAudit = await req('/api/audit?limit=300', { token: SUP_TOKEN });
  assert.ok(pushAudit.json.events.some((e) => e.action === 'push_subscribed'),
    'audit has push_subscribed');
  assert.ok(!JSON.stringify(pushAudit.json.events).includes(mockBase),
    'audit never contains push endpoint URL');

  // Revoking the device deletes its subscription.
  assert.equal(
    (await req(`/api/devices/${DEV2_ID}`, { method: 'DELETE', token: SUP_TOKEN })).status,
    200, 'revoke push device');
  const afterRevoke = await req(
    `/api/push/status?endpoint=${encodeURIComponent(supEndpoint)}`, { token: SUP_TOKEN });
  assert.equal(afterRevoke.json.subscribed, false, 'device revoke deletes subscription');
  assert.equal(
    (await req('/api/push/test', { method: 'POST', token: SUP_TOKEN, body: { endpoint: supEndpoint } })).status,
    404, 'no subscription left to test after revoke');

  // Static assets carry the push UI + SW handlers.
  const index30 = await req('/', { room: null });
  assert.ok(index30.text.includes('推播通知'), 'settings has push section');
  assert.ok(index30.text.includes('btn-push-toggle'), 'push toggle present');
  const swJs = await req('/sw.js', { room: null });
  assert.ok(swJs.text.includes("addEventListener('push'"), 'SW handles push');
  assert.ok(swJs.text.includes('notificationclick'), 'SW handles notification click');
  mockPush.close();

  ws.close();
  console.log(`[E2E] ALL 30 HARDENED SECURITY & WORKFLOW TESTS PASSED! (${wsEvents.length} WS frames verified)`);
}

run().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});

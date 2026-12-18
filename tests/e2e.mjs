import assert from 'node:assert/strict';

const BASE = process.env.WAR_ROOM_URL || 'http://localhost:8787';
const SUP_TOKEN = process.env.SUPERVISOR_TOKEN || 'dev-supervisor-local-2026';
const A_TOKEN = process.env.MUSE_A_TOKEN || 'dev-muse-a-local-2026';
const B_TOKEN = process.env.MUSE_B_TOKEN || 'dev-muse-b-local-2026';

const ROOM = `e2e-${Date.now()}`;

async function req(path, { method = 'GET', token = null, body = null, headers = {} } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${BASE}${path}${path.startsWith('/api/') ? `${sep}room=${ROOM}` : ''}`;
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
  console.log(`[E2E] Testing against ${BASE} (room=${ROOM})`);

  // 1. Static asset + health check
  const home = await req('/');
  assert.equal(home.status, 200, 'Static index.html should return 200');
  assert.match(home.text, /Muse 雙代理協作戰情室/, 'index.html should contain app title');

  const health = await req('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.tokens_configured, true);

  // 2. Auth & anti-spoofing checks
  const unauth = await req('/api/snapshot');
  assert.equal(unauth.status, 401, 'Unauthenticated request must fail');

  const spoofed = await req('/api/snapshot', {
    headers: { 'X-WarRoom-Role': 'supervisor' },
  });
  assert.equal(spoofed.status, 401, 'Spoofed role header without token must fail');

  const agentCannotConfirm = await req('/api/room/confirm', {
    method: 'POST',
    token: A_TOKEN,
  });
  assert.equal(agentCannotConfirm.status, 403, 'Muse A must not confirm tasks');

  const agentCannotPause = await req('/api/room/pause', {
    method: 'POST',
    token: B_TOKEN,
  });
  assert.equal(agentCannotPause.status, 403, 'Muse B must not pause room');

  // 3. One-time WebSocket ticket + live WebSocket connection
  const ticketRes = await req('/api/ws-ticket', { method: 'POST', token: SUP_TOKEN });
  assert.equal(ticketRes.status, 200);
  assert.ok(ticketRes.json.ticket, 'Ticket must be returned');

  const wsEvents = [];
  const wsUrl = `${BASE.replace(/^http/, 'ws')}/api/ws?room=${ROOM}&ticket=${ticketRes.json.ticket}`;
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
    ws.addEventListener('message', (ev) => {
      const frame = JSON.parse(ev.data);
      wsEvents.push(frame);
      if (frame.type === 'snapshot') {
        clearTimeout(timer);
        resolve();
      }
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.equal(wsEvents[0].type, 'snapshot', 'First WS frame must be initial snapshot');

  // Ticket reuse must be rejected
  const reuseRes = await req(`/api/ws?ticket=${ticketRes.json.ticket}`);
  assert.equal(reuseRes.status, 401, 'Used WS ticket must not be reusable');

  // 4. Supervisor initiates @all discussion
  const supMsg = await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '@all 請幫我規劃網站上線前檢查清單，討論後提出分工草案。' },
  });
  assert.equal(supMsg.status, 200);
  assert.equal(supMsg.json.room.phase, 'DISCUSSING');
  assert.equal(supMsg.json.room.next_speaker, 'muse_a');

  // Poll check: Muse A wakes, Muse B sleeps
  const pollA1 = await req('/api/poll?since=0', { token: A_TOKEN });
  assert.equal(pollA1.json.should_wake, true);
  assert.equal(pollA1.json.wake_reason, 'your_turn_to_discuss');
  assert.ok(Array.isArray(pollA1.json.recent_context));

  const pollB1 = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.equal(pollB1.json.should_wake, false, 'Muse B should wait for its turn');

  // 5. Muse A replies (with idempotency check)
  const aReply1 = await req('/api/messages', {
    method: 'POST',
    token: A_TOKEN,
    body: {
      content: '我建議拆成「效能與安全檢查」和「SEO 與備援回退」，@MuseB 你怎麼看？',
      target: 'muse_b',
      client_msg_id: 'a-turn-1',
    },
  });
  assert.equal(aReply1.status, 200);
  assert.equal(aReply1.json.room.next_speaker, 'muse_b');
  assert.equal(aReply1.json.room.ai_turns_used, 1);

  // Duplicate retry should be safely ignored
  const aDup = await req('/api/messages', {
    method: 'POST',
    token: A_TOKEN,
    body: {
      content: '我建議拆成「效能與安全檢查」和「SEO 與備援回退」，@MuseB 你怎麼看？',
      target: 'muse_b',
      client_msg_id: 'a-turn-1',
    },
  });
  assert.equal(aDup.json.duplicate, true, 'Duplicate client_msg_id must be deduplicated');
  assert.equal(aDup.json.room.ai_turns_used, 1, 'Duplicate retry must not consume a turn');

  // Now Muse B wakes, Muse A sleeps
  const pollB2 = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.equal(pollB2.json.should_wake, true);
  const pollA2 = await req('/api/poll?since=0', { token: A_TOKEN });
  assert.equal(pollA2.json.should_wake, false);

  // 6. Muse B replies and proposes tasks, signaling ready_for_confirm
  const bReply = await req('/api/messages', {
    method: 'POST',
    token: B_TOKEN,
    body: {
      content: '同意分工！我把兩項草案建好了，請監督者確認。',
      kind: 'proposal',
      target: 'supervisor',
      ready_for_confirm: true,
      proposed_tasks: [
        {
          title: '效能與安全檢查清單',
          description: '驗證 TLS、CSP、Token 隔離',
          assignee: 'muse_a',
          reviewer: 'muse_b',
          deliverable: '安全核對表',
        },
        {
          title: 'SEO 與異常回退腳本',
          description: '檢查 meta、sitemap 與 rollback 步驟',
          assignee: 'muse_b',
          reviewer: 'muse_a',
          deliverable: '回退 SOP',
        },
      ],
    },
  });
  assert.equal(bReply.status, 200);
  assert.equal(bReply.json.room.phase, 'AWAITING_CONFIRM');
  assert.equal(bReply.json.created_tasks.length, 2);

  // Both agents must sleep while awaiting supervisor confirmation
  const pollAWait = await req('/api/poll?since=0', { token: A_TOKEN });
  const pollBWait = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.equal(pollAWait.json.should_wake, false);
  assert.equal(pollBWait.json.should_wake, false);

  // Agent cannot self-confirm a proposed task
  const selfConfirm = await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: A_TOKEN,
    body: { status: 'in_progress' },
  });
  assert.equal(selfConfirm.status, 403, 'Agent cannot start unconfirmed task');

  // 7. Supervisor confirms all tasks -> parallel execution!
  const confirm = await req('/api/room/confirm', { method: 'POST', token: SUP_TOKEN });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.json.confirmed_count, 2);
  assert.equal(confirm.json.room.phase, 'EXECUTING');

  const pollAExec = await req('/api/poll?since=0', { token: A_TOKEN });
  const pollBExec = await req('/api/poll?since=0', { token: B_TOKEN });
  assert.equal(pollAExec.json.should_wake, true);
  assert.equal(pollAExec.json.wake_reason, 'assigned_tasks_pending');
  assert.equal(pollBExec.json.should_wake, true);
  assert.equal(pollBExec.json.wake_reason, 'assigned_tasks_pending');

  // Agent cannot reassign confirmed task
  const badReassign = await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: A_TOKEN,
    body: { assignee: 'muse_b' },
  });
  assert.equal(badReassign.status, 403, 'Agent cannot reassign confirmed task');

  // 8. Muse A completes T-001 -> review -> Muse B approves -> done
  await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: A_TOKEN,
    body: { status: 'in_progress', progress_note: '檢查中' },
  });
  await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: A_TOKEN,
    body: { status: 'review', progress_note: '完成初稿，送交複核' },
  });

  // Muse B executes T-002 -> done directly (or review then done)
  await req('/api/tasks/T-002', {
    method: 'PATCH',
    token: B_TOKEN,
    body: { status: 'in_progress', progress_note: '整理回退腳本中' },
  });
  await req('/api/tasks/T-002', {
    method: 'PATCH',
    token: B_TOKEN,
    body: { status: 'done', progress_note: '已完成回退 SOP' },
  });

  // Muse B sees T-001 peer review request
  const pollBRev = await req('/api/poll?since=9999', { token: B_TOKEN });
  assert.equal(pollBRev.json.should_wake, true);
  assert.equal(pollBRev.json.wake_reason, 'peer_review_requested');

  const finalApprove = await req('/api/tasks/T-001', {
    method: 'PATCH',
    token: B_TOKEN,
    body: { status: 'done', progress_note: '複核通過' },
  });
  assert.equal(finalApprove.status, 200);
  assert.equal(finalApprove.json.room.phase, 'IDLE', 'Room returns to IDLE once all confirmed tasks are done');

  // 9. Single-target routing (@MuseB only)
  const directB = await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '@MuseB 單獨問你一個小問題：備份保留幾天？' },
  });
  assert.equal(directB.json.room.next_speaker, 'muse_b');
  assert.equal(directB.json.room.single_target_mode, true);

  const pollASkip = await req('/api/poll?since=0', { token: A_TOKEN });
  assert.equal(pollASkip.json.should_wake, false, 'Muse A must not wake when only Muse B is mentioned');

  const bDirectAns = await req('/api/messages', {
    method: 'POST',
    token: B_TOKEN,
    body: { content: '建議保留 30 天每日快照。', target: 'supervisor' },
  });
  assert.equal(bDirectAns.json.room.phase, 'IDLE', 'Single-target answer returns cleanly without waking Muse A');
  assert.equal(bDirectAns.json.room.next_speaker, null);

  // 10. Emergency brake (/stop)
  await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '@all 開始討論第二個議題' },
  });
  const stopped = await req('/api/messages', {
    method: 'POST',
    token: SUP_TOKEN,
    body: { content: '/stop' },
  });
  assert.equal(stopped.json.room.phase, 'PAUSED');

  const blockedPost = await req('/api/messages', {
    method: 'POST',
    token: A_TOKEN,
    body: { content: '我想偷偷發言' },
  });
  assert.equal(blockedPost.status, 409, 'Agents cannot post while room is PAUSED');

  // Verify live WebSocket received real-time events throughout
  const wsMsgCount = wsEvents.filter((e) => e.type === 'message').length;
  assert.ok(wsMsgCount >= 5, `Expected >=5 live WS messages, got ${wsMsgCount}`);
  ws.close();

  console.log(`[E2E] ALL PASSED! (${wsEvents.length} live WS frames verified)`);
}

run().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});

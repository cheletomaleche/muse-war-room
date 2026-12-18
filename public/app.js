const STORAGE_KEY = 'muse_war_room_supervisor_token';

const PHASE_LABELS = {
  IDLE: '待機中',
  DISCUSSING: '即時討論中',
  AWAITING_CONFIRM: '待你確認分工',
  EXECUTING: '平行執行中',
  PAUSED: '已暫停',
};

const TASK_STATUS_LABELS = {
  proposed: '草案待確認',
  assigned: '待開工',
  in_progress: '執行中',
  review: '待交叉複核',
  done: '已完成',
  blocked: '卡關需介入',
  expired: '租約已過期',
};

const AGENT_STATE_LABELS = {
  offline: '離線',
  idle: '待機',
  thinking: '思考中',
  working: '執行中',
};

const state = {
  token: null,
  room: null,
  messages: [],
  tasks: [],
  ws: null,
  wsReconnectTimer: null,
  pingTimer: null,
  autoLoginChecked: false,
};

const $ = (id) => document.getElementById(id);

function showToast(text, duration = 2600) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), duration);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderSafeMarkdown(text) {
  const raw = String(text || '');
  // Split fenced code blocks first so inner content stays untouched
  const segments = raw.split(/```([\s\S]*?)```/g);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) {
        const cleaned = seg.replace(/^[a-zA-Z0-9_-]+\n/, '');
        return `<pre><code>${escapeHtml(cleaned)}</code></pre>`;
      }
      const lines = escapeHtml(seg).split('\n');
      let html = '';
      let inList = false;
      for (const line of lines) {
        const bullet = line.match(/^\s*[-*]\s+(.*)$/);
        const formatted = (bullet ? bullet[1] : line)
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

        if (bullet) {
          if (!inList) {
            html += '<ul>';
            inList = true;
          }
          html += `<li>${formatted}</li>`;
        } else {
          if (inList) {
            html += '</ul>';
            inList = false;
          }
          if (formatted.trim() !== '') {
            html += `<p>${formatted}</p>`;
          }
        }
      }
      if (inList) html += '</ul>';
      return html;
    })
    .join('');
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function formatAgo(ts) {
  if (!ts) return '未連線';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 10) return '剛剛';
  if (sec < 60) return `${sec}s 前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  return `${Math.floor(min / 60)}h 前`;
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.token) {
    headers.set('X-WarRoom-Token', state.token);
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function setWsStatus(mode, label) {
  const badge = $('ws-status');
  badge.className = `conn-badge conn-${mode}`;
  $('ws-status-text').textContent = label;
}

async function connectWebSocket() {
  clearTimeout(state.wsReconnectTimer);
  clearInterval(state.pingTimer);
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }

  setWsStatus('connecting', '連線中');
  try {
    const ticketRes = await api('/api/ws-ticket', { method: 'POST' });
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/api/ws?ticket=${encodeURIComponent(ticketRes.ticket)}`;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.addEventListener('open', () => {
      setWsStatus('online', '即時連線');
      state.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 25_000);
    });

    ws.addEventListener('message', (ev) => {
      let frame;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (frame.type === 'snapshot') {
        state.room = frame.payload.room;
        state.messages = frame.payload.messages || [];
        state.tasks = frame.payload.tasks || [];
        renderAll(true);
      } else if (frame.type === 'room_state') {
        state.room = frame.payload;
        renderHeader();
        renderBanner();
        renderFloorBar();
      } else if (frame.type === 'message') {
        const incoming = frame.payload;
        if (!state.messages.some((m) => m.id === incoming.id)) {
          state.messages.push(incoming);
          renderMessages(true);
        }
      } else if (frame.type === 'tasks') {
        state.tasks = frame.payload || [];
        renderTasks();
        renderBanner();
      }
    });

    ws.addEventListener('close', () => {
      clearInterval(state.pingTimer);
      setWsStatus('offline', '重連中');
      state.wsReconnectTimer = setTimeout(connectWebSocket, 2500);
    });

    ws.addEventListener('error', () => {
      setWsStatus('offline', '異常');
    });
  } catch (err) {
    setWsStatus('offline', '驗證失敗');
    if (err.status === 401) {
      showAuthGate('登入憑證無效或已過期，請重新輸入。');
    } else {
      state.wsReconnectTimer = setTimeout(connectWebSocket, 3500);
    }
  }
}

function getAgentName(id) {
  if (!state.room) return id === 'muse_a' ? 'Muse A' : 'Muse B';
  return state.room.agents[id]?.name || id;
}

function renderHeader() {
  if (!state.room) return;
  const r = state.room;
  $('room-title').textContent = r.title;
  document.title = `${r.title} · Cloudflare War Room`;

  const phaseEl = $('phase-badge');
  phaseEl.textContent = PHASE_LABELS[r.phase] || r.phase;
  phaseEl.className = `phase-badge phase-${r.phase}`;

  const modeEl = $('mode-badge');
  if (modeEl) {
    modeEl.textContent = r.mode === 'dispatch_only' ? '🔒 純派單模式' : '💬 討論＋派單';
  }
  $('turn-counter').textContent =
    r.mode === 'dispatch_only'
      ? `今日派單 ${r.daily_dispatches_used ?? 0} / ${r.max_daily_dispatches ?? 20}`
      : `討論輪次 ${r.ai_turns_used} / ${r.max_ai_turns} · 日派單 ${r.daily_dispatches_used ?? 0}/${r.max_daily_dispatches ?? 20}`;

  const topicEl = $('active-topic-label');
  if (r.topic) {
    topicEl.textContent = `議題：${r.topic}`;
    topicEl.classList.remove('hidden');
  } else {
    topicEl.classList.add('hidden');
  }

  for (const id of ['muse_a', 'muse_b']) {
    const ag = r.agents[id];
    const chip = $(`presence-${id}`);
    const isOnline = ag.state !== 'offline';
    chip.classList.toggle('is-online', isOnline);
    chip.querySelector('.presence-name').textContent = ag.name;
    const stateLabel = AGENT_STATE_LABELS[ag.state] || ag.state;
    chip.querySelector('.presence-state').textContent = isOnline
      ? `${stateLabel} · ${formatAgo(ag.last_seen_at)}`
      : '離線';
    chip.title = `${ag.name}（${ag.role}）\n最後回報：${formatAgo(ag.last_seen_at)}`;
  }

  // Update quick mention chips & select labels with custom agent names
  const chipA = document.querySelector('.chip[data-insert="@MuseA "]');
  const chipB = document.querySelector('.chip[data-insert="@MuseB "]');
  if (chipA) chipA.textContent = `@${r.agents.muse_a.name}`;
  if (chipB) chipB.textContent = `@${r.agents.muse_b.name}`;

  const optA = $('task-assignee-select')?.querySelector('option[value="muse_a"]');
  const optB = $('task-assignee-select')?.querySelector('option[value="muse_b"]');
  if (optA) optA.textContent = r.agents.muse_a.name;
  if (optB) optB.textContent = r.agents.muse_b.name;

  const revA = $('task-reviewer-select')?.querySelector('option[value="muse_a"]');
  const revB = $('task-reviewer-select')?.querySelector('option[value="muse_b"]');
  if (revA) revA.textContent = r.agents.muse_a.name;
  if (revB) revB.textContent = r.agents.muse_b.name;

  const pauseBtn = $('btn-pause-resume');
  if (r.phase === 'PAUSED') {
    pauseBtn.textContent = '▶ 恢復運作';
    pauseBtn.className = 'btn btn-resume';
  } else {
    pauseBtn.textContent = '⏸ 緊急暫停';
    pauseBtn.className = 'btn btn-danger-outline';
  }
}

function renderBanner() {
  const banner = $('action-banner');
  const actions = $('banner-actions');
  if (!state.room) {
    banner.classList.add('hidden');
    return;
  }

  const proposedCount = state.tasks.filter((t) => t.status === 'proposed').length;
  banner.classList.remove('is-paused');
  actions.innerHTML = '';

  if (state.room.phase === 'PAUSED') {
    banner.classList.remove('hidden');
    banner.classList.add('is-paused');
    $('banner-title').textContent = '戰情室已由監督者暫停';
    $('banner-desc').textContent = '兩台 Muse 均已靜止待命，不會消耗額度或發話。';
    const btn = document.createElement('button');
    btn.className = 'btn btn-resume btn-sm';
    btn.textContent = '▶ 恢復';
    btn.addEventListener('click', () => handlePauseResume());
    actions.appendChild(btn);
    return;
  }

  if (state.room.phase === 'AWAITING_CONFIRM') {
    banner.classList.remove('hidden');
    $('banner-title').textContent =
      proposedCount > 0
        ? `討論已收斂，共有 ${proposedCount} 項分工草案待你確認`
        : '本輪討論已暫停，等待你的下一步指示';
    $('banner-desc').textContent =
      proposedCount > 0
        ? '你可以在右側看板微調負責人，確認無誤後點擊啟動平行分工。'
        : '你可以直接輸入補充指示、增加討論輪次，或於右側手動建立分工。';

    const moreBtn = document.createElement('button');
    moreBtn.className = 'btn btn-secondary btn-sm';
    moreBtn.textContent = '+4 輪繼續討論';
    moreBtn.addEventListener('click', () => handleExtendTurns(4));
    actions.appendChild(moreBtn);

    if (proposedCount > 0) {
      const goBtn = document.createElement('button');
      goBtn.className = 'btn btn-confirm btn-sm';
      goBtn.textContent = '✓ 確認並啟動分工';
      goBtn.addEventListener('click', () => handleConfirmAll());
      actions.appendChild(goBtn);
    }
    return;
  }

  banner.classList.add('hidden');
}

function renderFloorBar() {
  const bar = $('floor-bar');
  if (!state.room || state.room.phase !== 'DISCUSSING' || !state.room.next_speaker) {
    bar.classList.add('hidden');
    return;
  }
  const speakerId = state.room.next_speaker;
  const speakerName = getAgentName(speakerId);
  const dot = bar.querySelector('.floor-dot');
  dot.style.background =
    speakerId === 'muse_a' ? 'var(--agent-a-dot)' : 'var(--agent-b-dot)';
  $('floor-text').textContent = `即時討論進行中 — 目前輪到 ${speakerName} 發言（第 ${state.room.ai_turns_used + 1} / ${state.room.max_ai_turns} 輪）`;
  bar.classList.remove('hidden');
}

function renderMessages(scrollToBottom = false) {
  const list = $('message-list');
  const empty = $('empty-chat');

  if (state.messages.length === 0) {
    list.innerHTML = '';
    list.appendChild(empty);
    empty.classList.remove('hidden');
    return;
  }

  const wasNearBottom =
    list.scrollHeight - list.scrollTop - list.clientHeight < 90;

  const frag = document.createDocumentFragment();
  for (const msg of state.messages) {
    if (msg.sender === 'system') {
      const row = document.createElement('div');
      row.className = 'msg-system';
      row.innerHTML = `<span class="msg-system-text">${escapeHtml(msg.content)}</span>`;
      frag.appendChild(row);
      continue;
    }

    const row = document.createElement('article');
    row.className = `msg-row sender-${msg.sender}`;

    const avatarText =
      msg.sender === 'supervisor' ? '監' : msg.sender === 'muse_a' ? 'A' : 'B';

    const targetLabel =
      msg.target === 'muse_a'
        ? `→ ${getAgentName('muse_a')}`
        : msg.target === 'muse_b'
          ? `→ ${getAgentName('muse_b')}`
          : msg.target === 'supervisor'
            ? '→ 監督者'
            : '';

    const kindLabel =
      msg.kind === 'proposal'
        ? '分工提案'
        : msg.kind === 'update'
          ? '進度回報'
          : msg.kind === 'review'
            ? '交叉複核'
            : '';

    row.innerHTML = `
      <div class="msg-avatar" aria-hidden="true">${avatarText}</div>
      <div class="msg-card">
        <div class="msg-header">
          <span class="msg-sender">${escapeHtml(msg.sender_name)}</span>
          ${targetLabel ? `<span class="msg-tag">${escapeHtml(targetLabel)}</span>` : ''}
          ${kindLabel ? `<span class="msg-tag">${escapeHtml(kindLabel)}</span>` : ''}
          <span class="msg-time">${formatTime(msg.created_at)}</span>
        </div>
        <div class="msg-body">${renderSafeMarkdown(msg.content)}</div>
      </div>
    `;
    frag.appendChild(row);
  }

  list.innerHTML = '';
  list.appendChild(frag);

  if (scrollToBottom || wasNearBottom) {
    list.scrollTop = list.scrollHeight;
  }
}

function buildTaskCard(task) {
  const card = document.createElement('div');
  card.className = `task-card${task.status === 'blocked' ? ' is-blocked' : ''}`;

  const assigneeName = getAgentName(task.assignee);
  const reviewerName =
    task.reviewer === 'supervisor'
      ? '監督者'
      : task.reviewer
        ? getAgentName(task.reviewer)
        : '無';

  card.innerHTML = `
    <div class="task-card-top">
      <span class="task-id">${escapeHtml(task.id)}</span>
      <span class="assignee-pill ${task.assignee}">${escapeHtml(assigneeName)}</span>
      ${task.scope_hash ? `<span class="task-id" title="scope_hash（確認綁定雜湊）">#${escapeHtml(task.scope_hash.slice(0, 6))}</span>` : ''}
      <span class="task-status-pill st-${task.status}">${TASK_STATUS_LABELS[task.status] || task.status}</span>
    </div>
    <h3 class="task-title">${escapeHtml(task.title)}</h3>
    ${task.description ? `<p class="task-desc">${escapeHtml(task.description)}</p>` : ''}
    ${task.forbidden ? `<p class="task-desc"><strong>禁止：</strong>${escapeHtml(task.forbidden)}</p>` : ''}
    <div class="task-meta">
      <span>複核：${escapeHtml(reviewerName)}</span>
      ${task.deliverable ? `<span>· 交付：${escapeHtml(task.deliverable)}</span>` : ''}
    </div>
    ${task.progress_note ? `<div class="task-note">${escapeHtml(task.progress_note)}</div>` : ''}
  `;

  const actions = document.createElement('div');
  actions.className = 'task-actions';

  const swapBtn = document.createElement('button');
  swapBtn.type = 'button';
  swapBtn.className = 'mini-btn';
  const nextAssignee = task.assignee === 'muse_a' ? 'muse_b' : 'muse_a';
  swapBtn.textContent = `改派給 ${getAgentName(nextAssignee)}`;
  swapBtn.addEventListener('click', () =>
    updateTask(task.id, {
      assignee: nextAssignee,
      reviewer: task.reviewer === nextAssignee ? task.assignee : task.reviewer,
    })
  );
  actions.appendChild(swapBtn);

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'mini-btn';
  editBtn.textContent = '編輯';
  editBtn.addEventListener('click', () => openTaskEditor(task));
  actions.appendChild(editBtn);

  if (task.status !== 'proposed' && task.status !== 'done') {
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'mini-btn';
    doneBtn.textContent = '標記完成';
    doneBtn.addEventListener('click', () => updateTask(task.id, { status: 'done' }));
    actions.appendChild(doneBtn);
  } else if (task.status === 'done') {
    const reopenBtn = document.createElement('button');
    reopenBtn.type = 'button';
    reopenBtn.className = 'mini-btn';
    reopenBtn.textContent = '重開';
    reopenBtn.addEventListener('click', () => updateTask(task.id, { status: 'assigned' }));
    actions.appendChild(reopenBtn);
  }

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'mini-btn danger';
  delBtn.textContent = '刪除';
  delBtn.addEventListener('click', () => deleteTask(task.id));
  actions.appendChild(delBtn);

  card.appendChild(actions);
  return card;
}

function renderTasks() {
  const proposed = state.tasks.filter((t) => t.status === 'proposed');
  const active = state.tasks.filter((t) => t.status !== 'proposed');

  $('proposed-count').textContent = String(proposed.length);
  $('active-count').textContent = String(active.length);
  $('mobile-task-count').textContent = String(state.tasks.length);

  const proposedList = $('proposed-list');
  proposedList.innerHTML = '';
  if (proposed.length === 0) {
    proposedList.innerHTML = `<div class="task-empty">尚無待確認草案。請在左側請 Muse 討論後提案，或按右上角「＋ 手動指派」。</div>`;
    $('confirm-bar').classList.add('hidden');
  } else {
    for (const t of proposed) proposedList.appendChild(buildTaskCard(t));
    $('confirm-bar').classList.remove('hidden');
  }

  const activeList = $('active-list');
  activeList.innerHTML = '';
  if (active.length === 0) {
    activeList.innerHTML = `<div class="task-empty">尚未有已確認執行的任務。</div>`;
  } else {
    for (const t of active) activeList.appendChild(buildTaskCard(t));
  }
}

function renderAll(scrollToBottom = false) {
  renderHeader();
  renderBanner();
  renderFloorBar();
  renderMessages(scrollToBottom);
  renderTasks();
}

/* ---------- Supervisor Actions ---------- */
async function handleSendMessage(e) {
  e.preventDefault();
  const input = $('composer-input');
  const content = input.value.trim();
  if (!content) return;

  const btn = $('composer-send-btn');
  btn.disabled = true;
  try {
    await api('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ content }),
    });
    input.value = '';
    input.style.height = 'auto';
  } catch (err) {
    showToast(`傳送失敗：${err.message}`);
  } finally {
    btn.disabled = false;
    input.focus();
  }
}

async function handleConfirmAll() {
  try {
    const res = await api('/api/room/confirm', { method: 'POST' });
    showToast(`已確認 ${res.confirmed_count} 項分工，開始平行執行！`);
  } catch (err) {
    showToast(err.message);
  }
}

async function handlePauseResume() {
  if (!state.room) return;
  try {
    if (state.room.phase === 'PAUSED') {
      await api('/api/room/resume', { method: 'POST', body: JSON.stringify({}) });
      showToast('戰情室已恢復運作');
    } else {
      await api('/api/room/pause', { method: 'POST' });
      showToast('已緊急暫停兩台 Muse');
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function handleExtendTurns(extra = 4) {
  try {
    await api('/api/room/extend-turns', {
      method: 'POST',
      body: JSON.stringify({ extra }),
    });
    showToast(`已增加 ${extra} 輪討論額度`);
  } catch (err) {
    showToast(err.message);
  }
}

function openTaskEditor(task = null) {
  const form = $('task-editor-form');
  form.classList.remove('hidden');
  if (task) {
    $('task-editor-heading').textContent = `編輯任務 ${task.id}`;
    $('task-edit-id').value = task.id;
    $('task-title-input').value = task.title;
    $('task-desc-input').value = task.description || '';
    $('task-forbidden-input').value = task.forbidden || '';
    $('task-deliverable-input').value = task.deliverable || '';
    $('task-assignee-select').value = task.assignee;
    $('task-reviewer-select').value = task.reviewer || 'supervisor';
    $('task-confirm-now-wrap').classList.add('hidden');
  } else {
    $('task-editor-heading').textContent = '新增分工任務';
    $('task-edit-id').value = '';
    $('task-title-input').value = '';
    $('task-desc-input').value = '';
    $('task-forbidden-input').value = '';
    $('task-deliverable-input').value = '';
    $('task-assignee-select').value = 'muse_a';
    $('task-reviewer-select').value = 'muse_b';
    $('task-confirm-now').checked = false;
    $('task-confirm-now-wrap').classList.remove('hidden');
  }
  $('task-title-input').focus();
}

function closeTaskEditor() {
  $('task-editor-form').classList.add('hidden');
}

async function handleTaskFormSubmit(e) {
  e.preventDefault();
  const editId = $('task-edit-id').value;
  const payload = {
    title: $('task-title-input').value.trim(),
    description: $('task-desc-input').value.trim(),
    forbidden: $('task-forbidden-input').value.trim(),
    deliverable: $('task-deliverable-input').value.trim(),
    assignee: $('task-assignee-select').value,
    reviewer: $('task-reviewer-select').value,
  };
  if (!payload.title) return;

  try {
    if (editId) {
      const res = await api(`/api/tasks/${encodeURIComponent(editId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      showToast(res.scope_invalidated ? `${editId} 範圍變更，確認已失效請重新確認` : `已更新 ${editId}`);
    } else {
      payload.confirm_immediately = $('task-confirm-now').checked;
      const res = await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showToast(`已建立 ${res.task.id}`);
    }
    closeTaskEditor();
  } catch (err) {
    showToast(`操作失敗：${err.message}`);
  }
}

async function updateTask(taskId, patch) {
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    showToast(res.scope_invalidated ? `${taskId} 負責人或範圍已改，退回待確認` : `已更新 ${taskId}`);
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteTask(taskId) {
  try {
    await api(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
    showToast(`已刪除 ${taskId}`);
  } catch (err) {
    showToast(err.message);
  }
}

function openSettingsModal() {
  if (!state.room) return;
  const r = state.room;
  $('set-room-title').value = r.title;
  $('set-room-mode').value = r.mode || 'discuss_and_dispatch';
  $('set-a-name').value = r.agents.muse_a.name;
  $('set-a-role').value = r.agents.muse_a.role;
  $('set-b-name').value = r.agents.muse_b.name;
  $('set-b-role').value = r.agents.muse_b.role;
  $('set-max-turns').value = r.max_ai_turns;
  $('set-max-pings').value = r.max_exec_pings;
  $('set-daily-limit').value = r.max_daily_dispatches ?? 20;
  $('set-lease-min').value = r.lease_minutes ?? 60;
  $('settings-modal').classList.remove('hidden');
}

async function handleSaveSettings(e) {
  e.preventDefault();
  try {
    await api('/api/room/settings', {
      method: 'POST',
      body: JSON.stringify({
        title: $('set-room-title').value.trim(),
        mode: $('set-room-mode').value,
        muse_a_name: $('set-a-name').value.trim(),
        muse_a_role: $('set-a-role').value.trim(),
        muse_b_name: $('set-b-name').value.trim(),
        muse_b_role: $('set-b-role').value.trim(),
        max_ai_turns: Number($('set-max-turns').value),
        max_exec_pings: Number($('set-max-pings').value),
        max_daily_dispatches: Number($('set-daily-limit').value),
        lease_minutes: Number($('set-lease-min').value),
      }),
    });
    $('settings-modal').classList.add('hidden');
    showToast('戰情室設定已更新');
  } catch (err) {
    showToast(err.message);
  }
}

async function handleExportJson() {
  try {
    const data = await api('/api/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `muse-war-room-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast('已匯出戰情室與稽核紀錄 JSON');
  } catch (err) {
    showToast(err.message);
  }
}

async function handleNewTopic(e) {
  e.preventDefault();
  try {
    await api('/api/room/new-topic', {
      method: 'POST',
      body: JSON.stringify({
        topic: $('new-topic-input').value.trim(),
        clear_done_tasks: $('clear-done-tasks').checked,
      }),
    });
    $('new-topic-input').value = '';
    $('topic-modal').classList.add('hidden');
    showToast('已重置為新議題');
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------- Auth Bootstrap ---------- */
function showAuthGate(errorMsg = '') {
  $('app-shell').classList.add('hidden');
  $('auth-gate').classList.remove('hidden');
  const errEl = $('auth-error');
  if (errorMsg) {
    errEl.textContent = errorMsg;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }
}

function enterApp() {
  $('auth-gate').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  connectWebSocket();
}

async function tryAuthenticate(token, persist = false) {
  state.token = token || null;
  const res = await api('/api/auth/check');
  if (res.role !== 'supervisor') {
    state.token = null;
    throw new Error('此 Token 不是監督者憑證，請使用 SUPERVISOR_TOKEN。');
  }
  if (token) {
    if (persist) {
      localStorage.setItem(STORAGE_KEY, token);
      sessionStorage.removeItem(STORAGE_KEY);
    } else {
      sessionStorage.setItem(STORAGE_KEY, token);
      localStorage.removeItem(STORAGE_KEY);
    }
  }
  enterApp();
}

async function bootstrap() {
  const saved = localStorage.getItem(STORAGE_KEY) || sessionStorage.getItem(STORAGE_KEY);
  try {
    // Works with either Cloudflare Access header or stored Bearer token
    await tryAuthenticate(saved, Boolean(localStorage.getItem(STORAGE_KEY)));
  } catch {
    showAuthGate();
  }
}

/* ---------- Event Wiring ---------- */
$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('auth-token-input').value.trim();
  const remember = $('auth-remember').checked;
  const btn = $('auth-submit-btn');
  btn.disabled = true;
  $('auth-error').classList.add('hidden');
  try {
    await tryAuthenticate(token, remember);
    $('auth-token-input').value = '';
  } catch (err) {
    showAuthGate(err.message || '驗證失敗，請確認 Token 是否正確。');
  } finally {
    btn.disabled = false;
  }
});

$('composer-form').addEventListener('submit', handleSendMessage);

$('composer-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer-form').requestSubmit();
  }
});

$('composer-input').addEventListener('input', (e) => {
  const el = e.target;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
});

document.querySelectorAll('.chip[data-insert]').forEach((chip) => {
  chip.addEventListener('click', () => {
    const input = $('composer-input');
    const text = chip.getAttribute('data-insert');
    input.value = input.value ? `${input.value} ${text}` : text;
    input.focus();
  });
});

$('chip-extend').addEventListener('click', () => handleExtendTurns(4));
$('btn-pause-resume').addEventListener('click', handlePauseResume);
$('btn-confirm-all').addEventListener('click', handleConfirmAll);
$('btn-add-task').addEventListener('click', () => openTaskEditor());
$('btn-cancel-task').addEventListener('click', closeTaskEditor);
$('task-editor-form').addEventListener('submit', handleTaskFormSubmit);

$('btn-settings').addEventListener('click', openSettingsModal);
$('btn-close-settings').addEventListener('click', () => $('settings-modal').classList.add('hidden'));
$('settings-form').addEventListener('submit', handleSaveSettings);

$('btn-new-topic').addEventListener('click', () => {
  $('topic-modal').classList.remove('hidden');
  $('new-topic-input').focus();
});
$('btn-close-topic').addEventListener('click', () => $('topic-modal').classList.add('hidden'));
$('btn-cancel-topic').addEventListener('click', () => $('topic-modal').classList.add('hidden'));
$('topic-form').addEventListener('submit', handleNewTopic);

$('btn-export').addEventListener('click', handleExportJson);
$('btn-logout').addEventListener('click', () => {
  localStorage.removeItem(STORAGE_KEY);
  sessionStorage.removeItem(STORAGE_KEY);
  state.token = null;
  if (state.ws) state.ws.close();
  $('settings-modal').classList.add('hidden');
  showAuthGate();
});

document.querySelectorAll('.mobile-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const pane = tab.getAttribute('data-pane');
    document.querySelectorAll('.mobile-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    $('pane-chat').classList.toggle('active', pane === 'chat');
    $('pane-tasks').classList.toggle('active', pane === 'tasks');
  });
});

// Refresh relative heartbeat timestamps every 10s without extra API calls
setInterval(() => {
  if (state.room) renderHeader();
}, 10_000);

bootstrap();

import { DurableObject } from 'cloudflare:workers';
import type {
  AgentActivityState,
  AgentId,
  AgentPresence,
  AuthRole,
  ChatMessage,
  Env,
  MessageKind,
  MessageTarget,
  PollResponse,
  RoomPhase,
  RoomSnapshot,
  RoomState,
  SenderId,
  TaskItem,
  TaskStatus,
} from './types';

const PRESENCE_OFFLINE_MS = 45_000;
const PRESENCE_FLUSH_MS = 20_000;

interface RoomMetaRow {
  room_id: string;
  title: string;
  topic: string;
  phase: RoomPhase;
  next_speaker: AgentId | null;
  turn_seq: number;
  single_target_mode: number;
  ai_turns_used: number;
  max_ai_turns: number;
  exec_pings_used: number;
  max_exec_pings: number;
  consecutive_passes: number;
  updated_at: number;
}

interface AgentRow {
  id: AgentId;
  name: string;
  role: string;
  state: AgentActivityState;
  last_seen_at: number | null;
  cursor_msg_id: number;
  handled_turn_seq: number;
}

interface MessageRow {
  id: number;
  sender: SenderId;
  sender_name: string;
  kind: MessageKind;
  content: string;
  target: MessageTarget;
  client_msg_id: string | null;
  meta_json: string | null;
  created_at: number;
}

interface TaskRow {
  seq: number;
  id: string;
  title: string;
  description: string;
  assignee: AgentId;
  reviewer: AgentId | 'supervisor' | null;
  status: TaskStatus;
  proposed_by: SenderId;
  confirmed_by_supervisor: number;
  deliverable: string;
  progress_note: string;
  created_at: number;
  updated_at: number;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function errorResponse(message: string, status = 400, code = 'BAD_REQUEST'): Response {
  return jsonResponse({ ok: false, error: message, code }, status);
}

function otherAgent(agent: AgentId): AgentId {
  return agent === 'muse_a' ? 'muse_b' : 'muse_a';
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export class WarRoomDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private liveSeenAt: Partial<Record<AgentId, number>> = {};
  private lastPersistedSeenAt: Partial<Record<AgentId, number>> = {};

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        phase TEXT NOT NULL DEFAULT 'IDLE',
        next_speaker TEXT,
        turn_seq INTEGER NOT NULL DEFAULT 0,
        single_target_mode INTEGER NOT NULL DEFAULT 0,
        ai_turns_used INTEGER NOT NULL DEFAULT 0,
        max_ai_turns INTEGER NOT NULL DEFAULT 6,
        exec_pings_used INTEGER NOT NULL DEFAULT 0,
        max_exec_pings INTEGER NOT NULL DEFAULT 6,
        consecutive_passes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'offline',
        last_seen_at INTEGER,
        cursor_msg_id INTEGER NOT NULL DEFAULT 0,
        handled_turn_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat',
        content TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'all',
        client_msg_id TEXT,
        meta_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedup
        ON messages(sender, client_msg_id)
        WHERE client_msg_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS tasks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        assignee TEXT NOT NULL,
        reviewer TEXT,
        status TEXT NOT NULL DEFAULT 'proposed',
        proposed_by TEXT NOT NULL,
        confirmed_by_supervisor INTEGER NOT NULL DEFAULT 0,
        deliverable TEXT NOT NULL DEFAULT '',
        progress_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ws_tickets (
        ticket TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    const now = Date.now();
    const existingMeta = this.sql.exec(`SELECT room_id FROM room_meta WHERE id = 1`).toArray();
    if (existingMeta.length === 0) {
      this.sql.exec(
        `INSERT INTO room_meta (
          id, room_id, title, topic, phase, next_speaker, turn_seq, single_target_mode,
          ai_turns_used, max_ai_turns, exec_pings_used, max_exec_pings, consecutive_passes, updated_at
        ) VALUES (1, ?, ?, '', 'IDLE', NULL, 0, 0, 0, 6, 0, 6, 0, ?)`,
        this.env.DEFAULT_ROOM_ID || 'main',
        'Muse 雙代理協作戰情室',
        now
      );
    }

    const agentAName = this.env.DEFAULT_MUSE_A_NAME || 'Muse A';
    const agentARole = this.env.DEFAULT_MUSE_A_ROLE || '主協調 / 架構與整合';
    const agentBName = this.env.DEFAULT_MUSE_B_NAME || 'Muse B';
    const agentBRole = this.env.DEFAULT_MUSE_B_ROLE || '深挖研究 / 挑戰與複核';

    this.sql.exec(
      `INSERT OR IGNORE INTO agents (id, name, role, state, last_seen_at, cursor_msg_id, handled_turn_seq)
       VALUES ('muse_a', ?, ?, 'offline', NULL, 0, 0)`,
      agentAName,
      agentARole
    );
    this.sql.exec(
      `INSERT OR IGNORE INTO agents (id, name, role, state, last_seen_at, cursor_msg_id, handled_turn_seq)
       VALUES ('muse_b', ?, ?, 'offline', NULL, 0, 0)`,
      agentBName,
      agentBRole
    );
  }

  private getMetaRow(): RoomMetaRow {
    const rows = this.sql.exec(`SELECT * FROM room_meta WHERE id = 1`).toArray();
    return rows[0] as unknown as RoomMetaRow;
  }

  private getAgentRows(): Record<AgentId, AgentRow> {
    const rows = this.sql.exec(`SELECT * FROM agents`).toArray() as unknown as AgentRow[];
    const map = {} as Record<AgentId, AgentRow>;
    for (const r of rows) {
      map[r.id] = r;
    }
    return map;
  }

  private buildRoomState(): RoomState {
    const meta = this.getMetaRow();
    const agentRows = this.getAgentRows();
    const now = Date.now();

    const formatAgent = (row: AgentRow): AgentPresence => {
      const seen = this.liveSeenAt[row.id] ?? row.last_seen_at;
      const isOnline = seen !== null && now - seen <= PRESENCE_OFFLINE_MS;
      const effectiveState: AgentActivityState = isOnline
        ? row.state === 'offline'
          ? 'idle'
          : row.state
        : 'offline';
      return {
        id: row.id,
        name: row.name,
        role: row.role,
        state: effectiveState,
        last_seen_at: seen,
        cursor_msg_id: row.cursor_msg_id,
        handled_turn_seq: row.handled_turn_seq,
      };
    };

    return {
      room_id: meta.room_id,
      title: meta.title,
      topic: meta.topic,
      phase: meta.phase,
      next_speaker: meta.next_speaker,
      turn_seq: meta.turn_seq,
      single_target_mode: meta.single_target_mode === 1,
      ai_turns_used: meta.ai_turns_used,
      max_ai_turns: meta.max_ai_turns,
      exec_pings_used: meta.exec_pings_used,
      max_exec_pings: meta.max_exec_pings,
      agents: {
        muse_a: formatAgent(agentRows.muse_a),
        muse_b: formatAgent(agentRows.muse_b),
      },
      updated_at: meta.updated_at,
    };
  }

  private mapMessage(row: MessageRow): ChatMessage {
    let meta: Record<string, unknown> | null = null;
    if (row.meta_json) {
      try {
        meta = JSON.parse(row.meta_json) as Record<string, unknown>;
      } catch {
        meta = null;
      }
    }
    return {
      id: row.id,
      sender: row.sender,
      sender_name: row.sender_name,
      kind: row.kind,
      content: row.content,
      target: row.target,
      client_msg_id: row.client_msg_id,
      meta,
      created_at: row.created_at,
    };
  }

  private getMessages(limit = 100, sinceId = 0): ChatMessage[] {
    if (sinceId > 0) {
      const rows = this.sql
        .exec(`SELECT * FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?`, sinceId, limit)
        .toArray() as unknown as MessageRow[];
      return rows.map((r) => this.mapMessage(r));
    }
    const rows = this.sql
      .exec(`SELECT * FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC`, limit)
      .toArray() as unknown as MessageRow[];
    return rows.map((r) => this.mapMessage(r));
  }

  private mapTask(row: TaskRow): TaskItem {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      assignee: row.assignee,
      reviewer: row.reviewer,
      status: row.status,
      proposed_by: row.proposed_by,
      confirmed_by_supervisor: row.confirmed_by_supervisor === 1,
      deliverable: row.deliverable,
      progress_note: row.progress_note,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private getTasks(): TaskItem[] {
    const rows = this.sql
      .exec(`SELECT * FROM tasks ORDER BY seq ASC`)
      .toArray() as unknown as TaskRow[];
    return rows.map((r) => this.mapTask(r));
  }

  private getTaskById(taskId: string): TaskItem | null {
    const rows = this.sql
      .exec(`SELECT * FROM tasks WHERE id = ?`, taskId)
      .toArray() as unknown as TaskRow[];
    return rows.length > 0 ? this.mapTask(rows[0]) : null;
  }

  private getSnapshot(limit = 120): RoomSnapshot {
    return {
      room: this.buildRoomState(),
      messages: this.getMessages(limit),
      tasks: this.getTasks(),
      server_time: Date.now(),
    };
  }

  private insertMessage(params: {
    sender: SenderId;
    sender_name: string;
    kind: MessageKind;
    content: string;
    target: MessageTarget;
    client_msg_id?: string | null;
    meta?: Record<string, unknown> | null;
  }): { message: ChatMessage; duplicate: boolean } {
    const clientMsgId = params.client_msg_id?.trim() || null;
    if (clientMsgId) {
      const existing = this.sql
        .exec(
          `SELECT * FROM messages WHERE sender = ? AND client_msg_id = ?`,
          params.sender,
          clientMsgId
        )
        .toArray() as unknown as MessageRow[];
      if (existing.length > 0) {
        return { message: this.mapMessage(existing[0]), duplicate: true };
      }
    }

    const now = Date.now();
    const metaJson = params.meta ? JSON.stringify(params.meta) : null;
    this.sql.exec(
      `INSERT INTO messages (sender, sender_name, kind, content, target, client_msg_id, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      params.sender,
      params.sender_name,
      params.kind,
      params.content,
      params.target,
      clientMsgId,
      metaJson,
      now
    );

    const inserted = this.sql
      .exec(`SELECT * FROM messages WHERE id = last_insert_rowid()`)
      .toArray() as unknown as MessageRow[];
    const message = this.mapMessage(inserted[0]);
    this.broadcast('message', message);
    return { message, duplicate: false };
  }

  private postSystem(content: string, meta?: Record<string, unknown>): ChatMessage {
    return this.insertMessage({
      sender: 'system',
      sender_name: '戰情系統',
      kind: 'system',
      content,
      target: 'all',
      meta: meta ?? null,
    }).message;
  }

  private detectTarget(content: string, explicitTarget?: MessageTarget): MessageTarget {
    if (explicitTarget && ['all', 'muse_a', 'muse_b', 'supervisor'].includes(explicitTarget)) {
      return explicitTarget;
    }

    const agents = this.getAgentRows();
    const lower = content.toLowerCase();
    const nameA = agents.muse_a.name.toLowerCase();
    const nameB = agents.muse_b.name.toLowerCase();

    const mentionsAll =
      /@(all|both|everyone|兩位|大家)\b/i.test(content) ||
      content.includes('@兩位') ||
      content.includes('@大家');
    if (mentionsAll) return 'all';

    const mentionsA =
      lower.includes('@muse_a') ||
      lower.includes('@musea') ||
      lower.includes(`@${nameA}`) ||
      (nameA.includes(' ') && lower.includes(`@${nameA.replace(/\s+/g, '')}`));

    const mentionsB =
      lower.includes('@muse_b') ||
      lower.includes('@museb') ||
      lower.includes(`@${nameB}`) ||
      (nameB.includes(' ') && lower.includes(`@${nameB.replace(/\s+/g, '')}`));

    if (mentionsA && mentionsB) return 'all';
    if (mentionsA) return 'muse_a';
    if (mentionsB) return 'muse_b';
    return 'all';
  }

  private updateMeta(fields: Partial<{
    title: string;
    topic: string;
    phase: RoomPhase;
    next_speaker: AgentId | null;
    turn_seq: number;
    single_target_mode: number;
    ai_turns_used: number;
    max_ai_turns: number;
    exec_pings_used: number;
    max_exec_pings: number;
    consecutive_passes: number;
  }>): void {
    const current = this.getMetaRow();
    const now = Date.now();
    this.sql.exec(
      `UPDATE room_meta SET
        title = ?,
        topic = ?,
        phase = ?,
        next_speaker = ?,
        turn_seq = ?,
        single_target_mode = ?,
        ai_turns_used = ?,
        max_ai_turns = ?,
        exec_pings_used = ?,
        max_exec_pings = ?,
        consecutive_passes = ?,
        updated_at = ?
       WHERE id = 1`,
      fields.title ?? current.title,
      fields.topic ?? current.topic,
      fields.phase ?? current.phase,
      fields.next_speaker !== undefined ? fields.next_speaker : current.next_speaker,
      fields.turn_seq ?? current.turn_seq,
      fields.single_target_mode ?? current.single_target_mode,
      fields.ai_turns_used ?? current.ai_turns_used,
      fields.max_ai_turns ?? current.max_ai_turns,
      fields.exec_pings_used ?? current.exec_pings_used,
      fields.max_exec_pings ?? current.max_exec_pings,
      fields.consecutive_passes ?? current.consecutive_passes,
      now
    );
    this.broadcast('room_state', this.buildRoomState());
  }

  private broadcast(type: string, payload: unknown): void {
    const packet = JSON.stringify({ type, payload, server_time: Date.now() });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(packet);
      } catch {
        try {
          ws.close(1011, 'Send failed');
        } catch {
          // ignore
        }
      }
    }
  }

  private touchAgentPresence(
    agent: AgentId,
    opts?: { state?: AgentActivityState; cursorMsgId?: number; forcePersist?: boolean }
  ): void {
    const now = Date.now();
    const prevLive = this.liveSeenAt[agent];
    const wasOffline = !prevLive || now - prevLive > PRESENCE_OFFLINE_MS;
    this.liveSeenAt[agent] = now;

    const current = this.getAgentRows()[agent];
    const nextState: AgentActivityState =
      opts?.state ?? (current.state === 'offline' ? 'idle' : current.state);
    const nextCursor = Math.max(current.cursor_msg_id, opts?.cursorMsgId ?? 0);

    const lastPersisted = this.lastPersistedSeenAt[agent] ?? current.last_seen_at ?? 0;
    const stateChanged = nextState !== current.state;
    const cursorChanged = nextCursor !== current.cursor_msg_id;
    const shouldPersist =
      opts?.forcePersist || stateChanged || cursorChanged || now - lastPersisted >= PRESENCE_FLUSH_MS;

    if (shouldPersist) {
      this.sql.exec(
        `UPDATE agents SET state = ?, last_seen_at = ?, cursor_msg_id = ? WHERE id = ?`,
        nextState,
        now,
        nextCursor,
        agent
      );
      this.lastPersistedSeenAt[agent] = now;
    }

    if (wasOffline || stateChanged) {
      this.broadcast('room_state', this.buildRoomState());
    }
  }

  private nextTaskId(): string {
    const rows = this.sql.exec(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM tasks`).toArray();
    const nextNum = Number((rows[0] as { max_seq: number }).max_seq) + 1;
    return `T-${String(nextNum).padStart(3, '0')}`;
  }

  private evaluateWake(agent: AgentId, unreadMessages: ChatMessage[]): {
    should_wake: boolean;
    wake_reason: string | null;
    wake_key: string | null;
    suggested_poll_ms: number;
  } {
    const meta = this.getMetaRow();
    const agentRow = this.getAgentRows()[agent];
    const tasks = this.getTasks();

    if (meta.phase === 'PAUSED' || meta.phase === 'AWAITING_CONFIRM') {
      return {
        should_wake: false,
        wake_reason: null,
        wake_key: null,
        suggested_poll_ms: 8_000,
      };
    }

    if (meta.phase === 'IDLE') {
      return {
        should_wake: false,
        wake_reason: null,
        wake_key: null,
        suggested_poll_ms: 12_000,
      };
    }

    if (meta.phase === 'DISCUSSING') {
      if (meta.next_speaker === agent && agentRow.handled_turn_seq < meta.turn_seq) {
        return {
          should_wake: true,
          wake_reason: 'your_turn_to_discuss',
          wake_key: `discuss:${meta.turn_seq}`,
          suggested_poll_ms: 2_000,
        };
      }
      return {
        should_wake: false,
        wake_reason: null,
        wake_key: null,
        suggested_poll_ms: 2_500,
      };
    }

    // EXECUTING phase
    const assignedTasks = tasks.filter((t) => t.assignee === agent && t.status === 'assigned');
    if (assignedTasks.length > 0) {
      return {
        should_wake: true,
        wake_reason: 'assigned_tasks_pending',
        wake_key: `assigned:${assignedTasks.map((t) => t.id).join(',')}`,
        suggested_poll_ms: 2_500,
      };
    }

    const reviewTasks = tasks.filter((t) => t.reviewer === agent && t.status === 'review');
    if (reviewTasks.length > 0) {
      return {
        should_wake: true,
        wake_reason: 'peer_review_requested',
        wake_key: `review:${reviewTasks.map((t) => `${t.id}:${t.updated_at}`).join(',')}`,
        suggested_poll_ms: 2_500,
      };
    }

    const peer = otherAgent(agent);
    const relevantSupervisorMsgs = unreadMessages.filter(
      (m) => m.sender === 'supervisor' && (m.target === agent || m.target === 'all')
    );
    if (relevantSupervisorMsgs.length > 0) {
      const latestId = relevantSupervisorMsgs[relevantSupervisorMsgs.length - 1].id;
      return {
        should_wake: true,
        wake_reason: 'supervisor_command',
        wake_key: `sup_msg:${latestId}`,
        suggested_poll_ms: 2_500,
      };
    }

    const peerDirectMsgs = unreadMessages.filter(
      (m) => m.sender === peer && m.target === agent && m.kind !== 'pass'
    );
    if (peerDirectMsgs.length > 0 && meta.exec_pings_used < meta.max_exec_pings) {
      const latestId = peerDirectMsgs[peerDirectMsgs.length - 1].id;
      return {
        should_wake: true,
        wake_reason: 'peer_direct_mention',
        wake_key: `peer_msg:${latestId}`,
        suggested_poll_ms: 2_500,
      };
    }

    return {
      should_wake: false,
      wake_reason: null,
      wake_key: null,
      suggested_poll_ms: 3_500,
    };
  }

  private async handleCreateWsTicket(role: AuthRole): Promise<Response> {
    const now = Date.now();
    // Cleanup expired tickets
    this.sql.exec(`DELETE FROM ws_tickets WHERE expires_at < ?`, now);

    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const ticket = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const expiresAt = now + 45_000;

    this.sql.exec(
      `INSERT INTO ws_tickets (ticket, role, expires_at) VALUES (?, ?, ?)`,
      ticket,
      role,
      expiresAt
    );

    return jsonResponse({ ok: true, ticket, role, expires_at: expiresAt });
  }

  private consumeWsTicket(ticket: string): AuthRole | null {
    const now = Date.now();
    const rows = this.sql
      .exec(`SELECT role, expires_at FROM ws_tickets WHERE ticket = ?`, ticket)
      .toArray() as Array<{ role: AuthRole; expires_at: number }>;
    if (rows.length === 0) return null;
    this.sql.exec(`DELETE FROM ws_tickets WHERE ticket = ?`, ticket);
    if (rows[0].expires_at < now) return null;
    return rows[0].role;
  }

  private handleWebSocketUpgrade(request: Request, role: AuthRole): Response {
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return errorResponse('Expected Upgrade: websocket', 426, 'UPGRADE_REQUIRED');
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, [role]);

    // Send initial room snapshot right away
    server.send(
      JSON.stringify({
        type: 'snapshot',
        payload: this.getSnapshot(120),
        server_time: Date.now(),
      })
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    try {
      const parsed = JSON.parse(message) as { type?: string };
      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', server_time: Date.now() }));
      }
    } catch {
      // ignore malformed client heartbeat frames
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  private async handlePostMessage(request: Request, role: AuthRole): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      content?: string;
      kind?: MessageKind;
      target?: MessageTarget;
      client_msg_id?: string;
      ready_for_confirm?: boolean;
      proposed_tasks?: Array<{
        title: string;
        description?: string;
        assignee: AgentId;
        reviewer?: AgentId | 'supervisor' | null;
        deliverable?: string;
      }>;
    } | null;

    if (!body || typeof body.content !== 'string') {
      return errorResponse('Missing message content');
    }

    const content = body.content.trim();
    const kind: MessageKind = body.kind || 'chat';
    if (!content && kind !== 'pass') {
      return errorResponse('Message content cannot be empty');
    }
    if (content.length > 12_000) {
      return errorResponse('Message exceeds 12,000 character limit');
    }

    // Handle Supervisor slash commands cleanly
    if (role === 'supervisor' && content.startsWith('/')) {
      const cmdRes = this.handleSupervisorSlashCommand(content);
      if (cmdRes) return cmdRes;
    }

    const meta = this.getMetaRow();
    const agents = this.getAgentRows();
    const target = this.detectTarget(content, body.target);
    const senderName = role === 'supervisor' ? '監督者' : agents[role].name;

    // Agents cannot post new discussion turns when PAUSED
    if (role !== 'supervisor' && meta.phase === 'PAUSED') {
      return errorResponse('Room is paused by supervisor', 409, 'ROOM_PAUSED');
    }

    // Handle silent pass by an agent (no chat clutter, advances floor cleanly)
    if (role !== 'supervisor' && kind === 'pass') {
      this.touchAgentPresence(role, { state: 'idle', forcePersist: true });
      this.sql.exec(
        `UPDATE agents SET handled_turn_seq = ? WHERE id = ?`,
        meta.turn_seq,
        role
      );

      if (meta.phase === 'DISCUSSING' && meta.next_speaker === role) {
        const nextPasses = meta.consecutive_passes + 1;
        const hasProposedTasks = this.getTasks().some((t) => t.status === 'proposed');

        if (nextPasses >= 2 || meta.ai_turns_used >= 2 || hasProposedTasks || meta.single_target_mode === 1) {
          this.updateMeta({
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            consecutive_passes: 0,
          });
          this.postSystem(`${agents[role].name} 表示無補充，討論收斂，等待監督者確認或指示。`);
        } else {
          const next = otherAgent(role);
          this.updateMeta({
            next_speaker: next,
            turn_seq: meta.turn_seq + 1,
            consecutive_passes: nextPasses,
          });
        }
      }

      return jsonResponse({ ok: true, passed: true, room: this.buildRoomState() });
    }

    const { message, duplicate } = this.insertMessage({
      sender: role,
      sender_name: senderName,
      kind,
      content,
      target,
      client_msg_id: body.client_msg_id ?? null,
      meta: body.ready_for_confirm ? { ready_for_confirm: true } : null,
    });

    if (duplicate) {
      return jsonResponse({
        ok: true,
        duplicate: true,
        message,
        room: this.buildRoomState(),
      });
    }

    // Optional inline task proposals attached by an agent or supervisor
    const createdTasks: TaskItem[] = [];
    if (Array.isArray(body.proposed_tasks) && body.proposed_tasks.length > 0) {
      for (const raw of body.proposed_tasks.slice(0, 10)) {
        if (!raw.title || (raw.assignee !== 'muse_a' && raw.assignee !== 'muse_b')) continue;
        const created = this.createTaskRecord({
          title: raw.title.trim(),
          description: (raw.description || '').trim(),
          assignee: raw.assignee,
          reviewer: raw.reviewer ?? otherAgent(raw.assignee),
          proposed_by: role,
          deliverable: (raw.deliverable || '').trim(),
          confirmed: false,
        });
        createdTasks.push(created);
      }
    }

    // State machine transition logic
    if (role === 'supervisor') {
      const updatedTopic = meta.topic || content.slice(0, 120);

      if (meta.phase === 'EXECUTING') {
        // Supervisor steering during execution keeps EXECUTING mode and wakes targeted agent(s)
        this.updateMeta({ topic: updatedTopic });
      } else {
        // Start or continue discussion!
        const firstSpeaker: AgentId = target === 'muse_b' ? 'muse_b' : 'muse_a';
        const singleMode = target === 'muse_a' || target === 'muse_b' ? 1 : 0;
        const resetTurns = meta.phase === 'IDLE' || meta.phase === 'AWAITING_CONFIRM' || meta.phase === 'PAUSED';

        this.updateMeta({
          topic: updatedTopic,
          phase: 'DISCUSSING',
          next_speaker: firstSpeaker,
          turn_seq: meta.turn_seq + 1,
          single_target_mode: singleMode,
          ai_turns_used: resetTurns ? 0 : meta.ai_turns_used,
          consecutive_passes: 0,
        });
      }
    } else {
      // Agent message
      this.touchAgentPresence(role, {
        state: meta.phase === 'EXECUTING' ? 'working' : 'idle',
        cursorMsgId: message.id,
        forcePersist: true,
      });
      this.sql.exec(
        `UPDATE agents SET handled_turn_seq = ? WHERE id = ?`,
        meta.turn_seq,
        role
      );

      if (meta.phase === 'DISCUSSING') {
        const nextTurns = meta.ai_turns_used + 1;
        const peer = otherAgent(role);
        const explicitPeerMention = target === peer;
        const wantsConfirm = Boolean(body.ready_for_confirm);

        if (nextTurns >= meta.max_ai_turns) {
          this.updateMeta({
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
          this.postSystem(
            `已達本輪討論上限（${nextTurns}/${meta.max_ai_turns}），自動暫停等待監督者拍板或點擊「繼續討論」。`
          );
        } else if (wantsConfirm && (nextTurns >= 2 || meta.single_target_mode === 1)) {
          this.updateMeta({
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
          this.postSystem(`${agents[role].name} 已提交分工草案，等待監督者確認開工。`);
        } else if (meta.single_target_mode === 1 && !explicitPeerMention) {
          // Supervisor directly asked only this Muse; don't let the other Muse barge in uninvited
          const hasDraft = this.getTasks().some((t) => t.status === 'proposed');
          this.updateMeta({
            phase: hasDraft ? 'AWAITING_CONFIRM' : 'IDLE',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
        } else {
          // Pass the floor cleanly to the other Muse for real-time discussion
          this.updateMeta({
            next_speaker: peer,
            turn_seq: meta.turn_seq + 1,
            ai_turns_used: nextTurns,
            single_target_mode: 0,
            consecutive_passes: 0,
          });
        }
      } else if (meta.phase === 'EXECUTING') {
        const peer = otherAgent(role);
        if (target === peer) {
          const nextPings = meta.exec_pings_used + 1;
          this.updateMeta({ exec_pings_used: nextPings });
          if (nextPings >= meta.max_exec_pings) {
            this.postSystem(
              `執行期間雙邊互相提問已達上限（${nextPings}/${meta.max_exec_pings}），後續需由監督者協調。`
            );
          }
        }
      }
    }

    return jsonResponse({
      ok: true,
      message,
      created_tasks: createdTasks,
      room: this.buildRoomState(),
    });
  }

  private handleSupervisorSlashCommand(content: string): Response | null {
    const parts = content.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    if (cmd === '/stop' || cmd === '/pause') {
      return this.handlePause();
    }
    if (cmd === '/resume') {
      const targetArg = parts[1]?.toLowerCase();
      const speaker: AgentId = targetArg === 'muse_b' || targetArg === 'b' ? 'muse_b' : 'muse_a';
      return this.handleResume(speaker);
    }
    if (cmd === '/go' || cmd === '/confirm') {
      return this.handleConfirmTasks();
    }
    if (cmd === '/more') {
      const extra = clampInt(parts[1] ?? 4, 1, 12, 4);
      return this.handleExtendTurns(extra);
    }
    return null;
  }

  private createTaskRecord(input: {
    title: string;
    description: string;
    assignee: AgentId;
    reviewer: AgentId | 'supervisor' | null;
    proposed_by: SenderId;
    deliverable: string;
    confirmed: boolean;
  }): TaskItem {
    const id = this.nextTaskId();
    const now = Date.now();
    const status: TaskStatus = input.confirmed ? 'assigned' : 'proposed';

    this.sql.exec(
      `INSERT INTO tasks (
        id, title, description, assignee, reviewer, status, proposed_by,
        confirmed_by_supervisor, deliverable, progress_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      id,
      input.title,
      input.description,
      input.assignee,
      input.reviewer,
      status,
      input.proposed_by,
      input.confirmed ? 1 : 0,
      input.deliverable,
      now,
      now
    );

    const task = this.getTaskById(id)!;
    this.broadcast('tasks', this.getTasks());
    return task;
  }

  private async handleCreateTask(request: Request, role: AuthRole): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      title?: string;
      description?: string;
      assignee?: AgentId;
      reviewer?: AgentId | 'supervisor' | null;
      deliverable?: string;
      confirm_immediately?: boolean;
    } | null;

    if (!body || !body.title?.trim()) {
      return errorResponse('Task title is required');
    }
    if (body.assignee !== 'muse_a' && body.assignee !== 'muse_b') {
      return errorResponse('Task assignee must be muse_a or muse_b');
    }

    const confirmNow = role === 'supervisor' && Boolean(body.confirm_immediately);
    const task = this.createTaskRecord({
      title: body.title.trim(),
      description: (body.description || '').trim(),
      assignee: body.assignee,
      reviewer: body.reviewer !== undefined ? body.reviewer : otherAgent(body.assignee),
      proposed_by: role,
      deliverable: (body.deliverable || '').trim(),
      confirmed: confirmNow,
    });

    if (confirmNow) {
      const agents = this.getAgentRows();
      this.updateMeta({ phase: 'EXECUTING', next_speaker: null });
      this.postSystem(
        `監督者直接指派任務 ${task.id}「${task.title}」給 ${agents[task.assignee].name}，開始執行。`
      );
    }

    return jsonResponse({ ok: true, task, tasks: this.getTasks(), room: this.buildRoomState() }, 201);
  }

  private async handleUpdateTask(
    request: Request,
    taskId: string,
    role: AuthRole
  ): Promise<Response> {
    const existing = this.getTaskById(taskId);
    if (!existing) {
      return errorResponse(`Task ${taskId} not found`, 404, 'NOT_FOUND');
    }

    const body = (await request.json().catch(() => null)) as {
      title?: string;
      description?: string;
      assignee?: AgentId;
      reviewer?: AgentId | 'supervisor' | null;
      status?: TaskStatus;
      deliverable?: string;
      progress_note?: string;
    } | null;

    if (!body) {
      return errorResponse('Invalid JSON payload');
    }

    // Security boundaries for non-supervisor updates
    if (role !== 'supervisor') {
      if (existing.confirmed_by_supervisor) {
        if (body.assignee && body.assignee !== existing.assignee) {
          return errorResponse('Only supervisor can reassign a confirmed task', 403, 'FORBIDDEN');
        }
        const isAssignee = existing.assignee === role;
        const isReviewer = existing.reviewer === role;
        if (!isAssignee && !isReviewer) {
          return errorResponse('You are neither assignee nor reviewer of this task', 403, 'FORBIDDEN');
        }
        if (body.status === 'proposed' || body.status === 'assigned') {
          return errorResponse('Agents cannot revert confirmed task assignment', 403, 'FORBIDDEN');
        }
        if (!isAssignee && isReviewer && body.status && !['done', 'in_progress', 'blocked'].includes(body.status)) {
          return errorResponse('Reviewer can only approve (done), request changes (in_progress), or flag blocked', 403, 'FORBIDDEN');
        }
      } else {
        // Draft task: agents cannot self-confirm
        if (body.status && body.status !== 'proposed') {
          return errorResponse('Only supervisor can confirm or start a proposed task', 403, 'FORBIDDEN');
        }
      }
    }

    const nextTitle = body.title !== undefined ? body.title.trim() || existing.title : existing.title;
    const nextDesc = body.description !== undefined ? body.description.trim() : existing.description;
    const nextAssignee: AgentId =
      body.assignee === 'muse_a' || body.assignee === 'muse_b' ? body.assignee : existing.assignee;
    const nextReviewer = body.reviewer !== undefined ? body.reviewer : existing.reviewer;
    const validStatuses: TaskStatus[] = [
      'proposed',
      'assigned',
      'in_progress',
      'review',
      'done',
      'blocked',
    ];
    const nextStatus: TaskStatus =
      body.status && validStatuses.includes(body.status) ? body.status : existing.status;
    const nextDeliverable =
      body.deliverable !== undefined ? body.deliverable.trim() : existing.deliverable;
    const nextNote =
      body.progress_note !== undefined ? body.progress_note.trim() : existing.progress_note;
    const nextConfirmed =
      role === 'supervisor' && nextStatus !== 'proposed'
        ? 1
        : existing.confirmed_by_supervisor
          ? 1
          : 0;
    const now = Date.now();

    this.sql.exec(
      `UPDATE tasks SET
        title = ?, description = ?, assignee = ?, reviewer = ?, status = ?,
        confirmed_by_supervisor = ?, deliverable = ?, progress_note = ?, updated_at = ?
       WHERE id = ?`,
      nextTitle,
      nextDesc,
      nextAssignee,
      nextReviewer,
      nextStatus,
      nextConfirmed,
      nextDeliverable,
      nextNote,
      now,
      taskId
    );

    const updated = this.getTaskById(taskId)!;
    const allTasks = this.getTasks();
    this.broadcast('tasks', allTasks);

    // Update agent presence state & check completion milestones
    const agents = this.getAgentRows();
    if (role !== 'supervisor') {
      const hasActive = allTasks.some(
        (t) => t.assignee === role && (t.status === 'assigned' || t.status === 'in_progress')
      );
      this.touchAgentPresence(role, { state: hasActive ? 'working' : 'idle', forcePersist: true });
    }

    if (nextStatus !== existing.status) {
      if (nextStatus === 'blocked') {
        this.postSystem(
          `⚠️ 任務 ${updated.id}「${updated.title}」回報卡關（${agents[updated.assignee].name}）：${updated.progress_note || '未附說明'}`
        );
      } else if (nextStatus === 'review' && updated.reviewer && updated.reviewer !== 'supervisor') {
        this.postSystem(
          `任務 ${updated.id}「${updated.title}」已送交 ${agents[updated.reviewer].name} 交叉複核。`
        );
      } else if (nextStatus === 'done') {
        const meta = this.getMetaRow();
        const confirmedTasks = allTasks.filter((t) => t.confirmed_by_supervisor);
        const allDone =
          confirmedTasks.length > 0 && confirmedTasks.every((t) => t.status === 'done');
        if (allDone && meta.phase === 'EXECUTING') {
          this.updateMeta({ phase: 'IDLE', next_speaker: null });
          this.postSystem(
            `✅ 所有已確認分工（共 ${confirmedTasks.length} 項）均已完成，請監督者驗收！`
          );
        }
      }
    }

    return jsonResponse({ ok: true, task: updated, tasks: allTasks, room: this.buildRoomState() });
  }

  private handleDeleteTask(taskId: string, role: AuthRole): Response {
    if (role !== 'supervisor') {
      return errorResponse('Only supervisor can delete tasks', 403, 'FORBIDDEN');
    }
    const existing = this.getTaskById(taskId);
    if (!existing) {
      return errorResponse(`Task ${taskId} not found`, 404, 'NOT_FOUND');
    }
    this.sql.exec(`DELETE FROM tasks WHERE id = ?`, taskId);
    const tasks = this.getTasks();
    this.broadcast('tasks', tasks);
    return jsonResponse({ ok: true, deleted: taskId, tasks });
  }

  private handleConfirmTasks(): Response {
    const tasks = this.getTasks();
    const proposed = tasks.filter((t) => t.status === 'proposed');
    if (proposed.length === 0) {
      return errorResponse('目前沒有待確認的分工草案，請先新增或請 Muse 提出草案。', 400, 'NO_PROPOSED_TASKS');
    }

    const now = Date.now();
    this.sql.exec(
      `UPDATE tasks SET status = 'assigned', confirmed_by_supervisor = 1, updated_at = ?
       WHERE status = 'proposed'`,
      now
    );

    const updatedTasks = this.getTasks();
    const agents = this.getAgentRows();
    const aCount = proposed.filter((t) => t.assignee === 'muse_a').length;
    const bCount = proposed.filter((t) => t.assignee === 'muse_b').length;

    this.updateMeta({
      phase: 'EXECUTING',
      next_speaker: null,
      exec_pings_used: 0,
      consecutive_passes: 0,
    });

    this.broadcast('tasks', updatedTasks);
    this.postSystem(
      `✅ 監督者已確認 ${proposed.length} 項分工（${agents.muse_a.name}: ${aCount} 項、${agents.muse_b.name}: ${bCount} 項），正式進入平行執行！`,
      { confirmed_ids: proposed.map((t) => t.id) }
    );

    return jsonResponse({
      ok: true,
      confirmed_count: proposed.length,
      tasks: updatedTasks,
      room: this.buildRoomState(),
    });
  }

  private handlePause(): Response {
    this.updateMeta({ phase: 'PAUSED', next_speaker: null });
    this.postSystem('🛑 監督者已暫停戰情室，兩台 Muse 均進入靜止待命。');
    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private handleResume(speaker: AgentId = 'muse_a'): Response {
    const meta = this.getMetaRow();
    const hasConfirmedActive = this.getTasks().some(
      (t) =>
        t.confirmed_by_supervisor &&
        ['assigned', 'in_progress', 'review'].includes(t.status)
    );

    if (hasConfirmedActive) {
      this.updateMeta({ phase: 'EXECUTING', next_speaker: null });
      this.postSystem('▶ 監督者已恢復戰情室，回到「平行執行」階段。');
    } else {
      const nextMax =
        meta.ai_turns_used >= meta.max_ai_turns ? meta.max_ai_turns + 4 : meta.max_ai_turns;
      this.updateMeta({
        phase: 'DISCUSSING',
        next_speaker: speaker,
        turn_seq: meta.turn_seq + 1,
        max_ai_turns: nextMax,
        consecutive_passes: 0,
      });
      const agents = this.getAgentRows();
      this.postSystem(`▶ 監督者已恢復討論，由 ${agents[speaker].name} 接續發言。`);
    }
    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private handleExtendTurns(extra: number): Response {
    const meta = this.getMetaRow();
    const nextMax = Math.min(30, meta.max_ai_turns + extra);
    const nextSpeaker: AgentId = meta.next_speaker || 'muse_a';
    this.updateMeta({
      phase: 'DISCUSSING',
      max_ai_turns: nextMax,
      next_speaker: nextSpeaker,
      turn_seq: meta.turn_seq + 1,
      consecutive_passes: 0,
    });
    this.postSystem(`➕ 監督者增加 ${extra} 輪討論額度（上限調整為 ${nextMax} 輪），繼續討論。`);
    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private async handleUpdateSettings(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      title?: string;
      topic?: string;
      max_ai_turns?: number;
      max_exec_pings?: number;
      muse_a_name?: string;
      muse_a_role?: string;
      muse_b_name?: string;
      muse_b_role?: string;
    } | null;

    if (!body) return errorResponse('Invalid JSON');

    if (body.muse_a_name !== undefined || body.muse_a_role !== undefined) {
      const a = this.getAgentRows().muse_a;
      this.sql.exec(
        `UPDATE agents SET name = ?, role = ? WHERE id = 'muse_a'`,
        body.muse_a_name?.trim() || a.name,
        body.muse_a_role?.trim() ?? a.role
      );
    }
    if (body.muse_b_name !== undefined || body.muse_b_role !== undefined) {
      const b = this.getAgentRows().muse_b;
      this.sql.exec(
        `UPDATE agents SET name = ?, role = ? WHERE id = 'muse_b'`,
        body.muse_b_name?.trim() || b.name,
        body.muse_b_role?.trim() ?? b.role
      );
    }

    const meta = this.getMetaRow();
    this.updateMeta({
      title: body.title?.trim() || meta.title,
      topic: body.topic !== undefined ? body.topic.trim() : meta.topic,
      max_ai_turns:
        body.max_ai_turns !== undefined
          ? clampInt(body.max_ai_turns, 2, 30, meta.max_ai_turns)
          : meta.max_ai_turns,
      max_exec_pings:
        body.max_exec_pings !== undefined
          ? clampInt(body.max_exec_pings, 0, 20, meta.max_exec_pings)
          : meta.max_exec_pings,
    });

    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private async handleNewTopic(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as {
      topic?: string;
      clear_done_tasks?: boolean;
    };

    if (body.clear_done_tasks) {
      this.sql.exec(`DELETE FROM tasks WHERE status = 'done'`);
      this.broadcast('tasks', this.getTasks());
    }

    const topicText = (body.topic || '').trim();
    this.updateMeta({
      topic: topicText,
      phase: 'IDLE',
      next_speaker: null,
      ai_turns_used: 0,
      exec_pings_used: 0,
      single_target_mode: 0,
      consecutive_passes: 0,
    });

    this.postSystem(
      topicText ? `🧭 監督者開啟新議題：「${topicText}」` : '🧭 監督者已重置本輪議題狀態，進入待機。'
    );

    return jsonResponse({
      ok: true,
      room: this.buildRoomState(),
      tasks: this.getTasks(),
    });
  }

  private handlePoll(url: URL, agent: AgentId): Response {
    const since = Math.max(0, Number(url.searchParams.get('since') || '0') || 0);
    const stateParam = url.searchParams.get('state') as AgentActivityState | null;

    this.touchAgentPresence(agent, {
      state:
        stateParam && ['idle', 'thinking', 'working'].includes(stateParam)
          ? stateParam
          : undefined,
      cursorMsgId: since,
    });

    const unread = this.getMessages(50, since);
    const decision = this.evaluateWake(agent, unread);
    const tasks = this.getTasks();
    const myTasks = tasks.filter((t) => t.assignee === agent || t.reviewer === agent);

    const resp: PollResponse = {
      ok: true,
      agent,
      server_time: Date.now(),
      room: this.buildRoomState(),
      should_wake: decision.should_wake,
      wake_reason: decision.wake_reason,
      wake_key: decision.wake_key,
      suggested_poll_ms: decision.suggested_poll_ms,
      unread_messages: unread,
      my_tasks: myTasks,
    };

    if (decision.should_wake) {
      resp.recent_context = this.getMessages(25);
      resp.all_tasks = tasks;
    }

    return jsonResponse(resp);
  }

  private async handleAgentState(request: Request, agent: AgentId): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      state?: AgentActivityState;
      cursor_msg_id?: number;
    } | null;

    if (!body) return errorResponse('Invalid JSON');
    const valid: AgentActivityState[] = ['idle', 'thinking', 'working', 'offline'];
    const nextState = body.state && valid.includes(body.state) ? body.state : 'idle';

    this.touchAgentPresence(agent, {
      state: nextState,
      cursorMsgId: typeof body.cursor_msg_id === 'number' ? body.cursor_msg_id : undefined,
      forcePersist: true,
    });

    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // WebSocket upgrade uses one-time ticket (validated inside DO) or forwarded authenticated role header
    if (path === '/api/ws') {
      const ticket = url.searchParams.get('ticket');
      let role = request.headers.get('X-WarRoom-Role') as AuthRole | null;
      if (!role && ticket) {
        role = this.consumeWsTicket(ticket);
      }
      if (!role) {
        return errorResponse('Invalid or expired WebSocket ticket', 401, 'UNAUTHORIZED');
      }
      return this.handleWebSocketUpgrade(request, role);
    }

    const role = request.headers.get('X-WarRoom-Role') as AuthRole | null;
    if (!role) {
      return errorResponse('Missing authenticated role', 401, 'UNAUTHORIZED');
    }

    if (path === '/api/ws-ticket' && method === 'POST') {
      return this.handleCreateWsTicket(role);
    }

    if (path === '/api/snapshot' && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 10, 300, 120);
      return jsonResponse({ ok: true, role, ...this.getSnapshot(limit) });
    }

    if (path === '/api/poll' && method === 'GET') {
      if (role === 'supervisor') {
        return errorResponse('Poll endpoint is for Muse agents; use /api/snapshot or /api/ws for supervisor', 400);
      }
      return this.handlePoll(url, role);
    }

    if (path === '/api/agent/state' && method === 'POST') {
      if (role === 'supervisor') {
        return errorResponse('Only Muse agents can report agent state', 403, 'FORBIDDEN');
      }
      return this.handleAgentState(request, role);
    }

    if (path === '/api/messages' && method === 'GET') {
      const since = Math.max(0, Number(url.searchParams.get('since') || '0') || 0);
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
      return jsonResponse({ ok: true, messages: this.getMessages(limit, since) });
    }

    if (path === '/api/messages' && method === 'POST') {
      return this.handlePostMessage(request, role);
    }

    if (path === '/api/tasks' && method === 'GET') {
      return jsonResponse({ ok: true, tasks: this.getTasks() });
    }

    if (path === '/api/tasks' && method === 'POST') {
      return this.handleCreateTask(request, role);
    }

    const taskMatch = path.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)$/);
    if (taskMatch) {
      const taskId = taskMatch[1];
      if (method === 'PATCH') {
        return this.handleUpdateTask(request, taskId, role);
      }
      if (method === 'DELETE') {
        return this.handleDeleteTask(taskId, role);
      }
    }

    // Supervisor-only control endpoints
    if (path === '/api/room/confirm' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleConfirmTasks();
    }

    if (path === '/api/room/pause' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handlePause();
    }

    if (path === '/api/room/resume' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const body = (await request.json().catch(() => ({}))) as { speaker?: AgentId };
      return this.handleResume(body.speaker === 'muse_b' ? 'muse_b' : 'muse_a');
    }

    if (path === '/api/room/extend-turns' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const body = (await request.json().catch(() => ({}))) as { extra?: number };
      return this.handleExtendTurns(clampInt(body.extra, 1, 12, 4));
    }

    if (path === '/api/room/settings' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleUpdateSettings(request);
    }

    if (path === '/api/room/new-topic' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleNewTopic(request);
    }

    return errorResponse(`Route not found: ${method} ${path}`, 404, 'NOT_FOUND');
  }
}

import { DurableObject } from 'cloudflare:workers';
import {
  clampInt,
  computeTaskScopeHash,
  detectMentionTarget,
  errorResponse,
  jsonResponse,
  otherAgent,
  utcDayKey,
} from './room-utils';
import type {
  AgentActivityState,
  AgentId,
  AgentPresence,
  AuditEvent,
  AuthRole,
  ChatMessage,
  Env,
  MessageKind,
  MessageTarget,
  PollResponse,
  RoomMode,
  RoomPhase,
  RoomSnapshot,
  RoomState,
  SenderId,
  TaskItem,
  TaskStatus,
} from './types';

const PRESENCE_OFFLINE_MS = 75_000;
const PRESENCE_FLUSH_MS = 25_000;
const AGENT_MSG_RATE_WINDOW_MS = 60_000;
const AGENT_MSG_RATE_LIMIT = 12;

interface RoomMetaRow {
  room_id: string;
  title: string;
  topic: string;
  mode: RoomMode;
  phase: RoomPhase;
  next_speaker: AgentId | null;
  turn_seq: number;
  single_target_mode: number;
  ai_turns_used: number;
  max_ai_turns: number;
  exec_pings_used: number;
  max_exec_pings: number;
  consecutive_passes: number;
  daily_dispatches_day: string;
  daily_dispatches_used: number;
  max_daily_dispatches: number;
  lease_minutes: number;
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
  forbidden: string;
  assignee: AgentId;
  reviewer: AgentId | 'supervisor' | null;
  status: TaskStatus;
  proposed_by: SenderId;
  confirmed_by_supervisor: number;
  scope_hash: string;
  confirmed_scope_hash: string | null;
  lease_expires_at: number | null;
  deliverable: string;
  progress_note: string;
  created_at: number;
  updated_at: number;
}

interface AuditRow {
  id: number;
  task_id: string | null;
  actor: SenderId;
  action: string;
  detail_json: string | null;
  created_at: number;
}

export class WarRoomDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private liveSeenAt: Partial<Record<AgentId, number>> = {};
  private lastPersistedSeenAt: Partial<Record<AgentId, number>> = {};
  private agentRateWindow: Record<AgentId, number[]> = { muse_a: [], muse_b: [] };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private safeAlter(statement: string): void {
    try {
      this.sql.exec(statement);
    } catch {
      // Column already exists
    }
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'discuss_and_dispatch',
        phase TEXT NOT NULL DEFAULT 'IDLE',
        next_speaker TEXT,
        turn_seq INTEGER NOT NULL DEFAULT 0,
        single_target_mode INTEGER NOT NULL DEFAULT 0,
        ai_turns_used INTEGER NOT NULL DEFAULT 0,
        max_ai_turns INTEGER NOT NULL DEFAULT 6,
        exec_pings_used INTEGER NOT NULL DEFAULT 0,
        max_exec_pings INTEGER NOT NULL DEFAULT 6,
        consecutive_passes INTEGER NOT NULL DEFAULT 0,
        daily_dispatches_day TEXT NOT NULL DEFAULT '',
        daily_dispatches_used INTEGER NOT NULL DEFAULT 0,
        max_daily_dispatches INTEGER NOT NULL DEFAULT 20,
        lease_minutes INTEGER NOT NULL DEFAULT 60,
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
        forbidden TEXT NOT NULL DEFAULT '',
        assignee TEXT NOT NULL,
        reviewer TEXT,
        status TEXT NOT NULL DEFAULT 'proposed',
        proposed_by TEXT NOT NULL,
        confirmed_by_supervisor INTEGER NOT NULL DEFAULT 0,
        scope_hash TEXT NOT NULL DEFAULT '',
        confirmed_scope_hash TEXT,
        lease_expires_at INTEGER,
        deliverable TEXT NOT NULL DEFAULT '',
        progress_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ws_tickets (
        ticket TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    // Forward-compatible column additions for existing v1 SQLite Durable Objects
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN mode TEXT NOT NULL DEFAULT 'discuss_and_dispatch'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN daily_dispatches_day TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN daily_dispatches_used INTEGER NOT NULL DEFAULT 0`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN max_daily_dispatches INTEGER NOT NULL DEFAULT 20`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN lease_minutes INTEGER NOT NULL DEFAULT 60`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN forbidden TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN scope_hash TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN confirmed_scope_hash TEXT`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN lease_expires_at INTEGER`);

    const now = Date.now();
    const today = utcDayKey(now);
    const existingMeta = this.sql.exec(`SELECT room_id FROM room_meta WHERE id = 1`).toArray();
    if (existingMeta.length === 0) {
      this.sql.exec(
        `INSERT INTO room_meta (
          id, room_id, title, topic, mode, phase, next_speaker, turn_seq, single_target_mode,
          ai_turns_used, max_ai_turns, exec_pings_used, max_exec_pings, consecutive_passes,
          daily_dispatches_day, daily_dispatches_used, max_daily_dispatches, lease_minutes, updated_at
        ) VALUES (1, ?, ?, '', 'discuss_and_dispatch', 'IDLE', NULL, 0, 0, 0, 6, 0, 6, 0, ?, 0, 20, 60, ?)`,
        this.env.DEFAULT_ROOM_ID || 'main',
        'Muse 雙代理協作戰情室',
        today,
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
    const row = rows[0] as unknown as RoomMetaRow;
    const today = utcDayKey();
    if (row.daily_dispatches_day !== today) {
      this.sql.exec(
        `UPDATE room_meta SET daily_dispatches_day = ?, daily_dispatches_used = 0 WHERE id = 1`,
        today
      );
      row.daily_dispatches_day = today;
      row.daily_dispatches_used = 0;
    }
    return row;
  }

  private getAgentRows(): Record<AgentId, AgentRow> {
    const rows = this.sql.exec(`SELECT * FROM agents`).toArray() as unknown as AgentRow[];
    const map = {} as Record<AgentId, AgentRow>;
    for (const r of rows) map[r.id] = r;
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
      mode: meta.mode || 'discuss_and_dispatch',
      phase: meta.phase,
      next_speaker: meta.next_speaker,
      turn_seq: meta.turn_seq,
      single_target_mode: meta.single_target_mode === 1,
      ai_turns_used: meta.ai_turns_used,
      max_ai_turns: meta.max_ai_turns,
      exec_pings_used: meta.exec_pings_used,
      max_exec_pings: meta.max_exec_pings,
      daily_dispatches_used: meta.daily_dispatches_used,
      max_daily_dispatches: meta.max_daily_dispatches,
      lease_minutes: meta.lease_minutes,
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
      forbidden: row.forbidden || '',
      assignee: row.assignee,
      reviewer: row.reviewer,
      status: row.status,
      proposed_by: row.proposed_by,
      confirmed_by_supervisor: row.confirmed_by_supervisor === 1,
      scope_hash: row.scope_hash || '',
      confirmed_scope_hash: row.confirmed_scope_hash ?? null,
      lease_expires_at: row.lease_expires_at ?? null,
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

  private recordAudit(
    actor: SenderId,
    action: string,
    taskId: string | null = null,
    detail: Record<string, unknown> | null = null
  ): void {
    this.sql.exec(
      `INSERT INTO task_events (task_id, actor, action, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      taskId,
      actor,
      action,
      detail ? JSON.stringify(detail) : null,
      Date.now()
    );
  }

  private getAuditEvents(limit = 100): AuditEvent[] {
    const rows = this.sql
      .exec(`SELECT * FROM task_events ORDER BY id DESC LIMIT ?`, limit)
      .toArray() as unknown as AuditRow[];
    return rows.map((r) => ({
      id: r.id,
      task_id: r.task_id,
      actor: r.actor,
      action: r.action,
      detail: r.detail_json ? (JSON.parse(r.detail_json) as Record<string, unknown>) : null,
      created_at: r.created_at,
    }));
  }

  private getSnapshot(limit = 120): RoomSnapshot {
    return {
      room: this.buildRoomState(),
      messages: this.getMessages(limit),
      tasks: this.getTasks(),
      server_time: Date.now(),
    };
  }

  private checkAgentRateLimit(agent: AgentId): boolean {
    const now = Date.now();
    const recent = this.agentRateWindow[agent].filter((t) => now - t < AGENT_MSG_RATE_WINDOW_MS);
    if (recent.length >= AGENT_MSG_RATE_LIMIT) {
      this.agentRateWindow[agent] = recent;
      return false;
    }
    recent.push(now);
    this.agentRateWindow[agent] = recent;
    return true;
  }

  private async scheduleNextLeaseAlarm(): Promise<void> {
    const rows = this.sql
      .exec(
        `SELECT MIN(lease_expires_at) AS next_exp FROM tasks
         WHERE confirmed_by_supervisor = 1
           AND status IN ('assigned', 'in_progress')
           AND lease_expires_at IS NOT NULL`
      )
      .toArray() as Array<{ next_exp: number | null }>;
    const nextExp = rows[0]?.next_exp;
    if (typeof nextExp === 'number' && nextExp > 0) {
      await this.ctx.storage.setAlarm(nextExp);
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const expiredRows = this.sql
      .exec(
        `SELECT * FROM tasks
         WHERE confirmed_by_supervisor = 1
           AND status IN ('assigned', 'in_progress')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?`,
        now
      )
      .toArray() as unknown as TaskRow[];

    if (expiredRows.length === 0) {
      await this.scheduleNextLeaseAlarm();
      return;
    }

    const agents = this.getAgentRows();
    for (const row of expiredRows) {
      this.sql.exec(
        `UPDATE tasks SET status = 'expired', lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
        now,
        row.id
      );
      this.recordAudit('system', 'lease_expired', row.id, {
        previous_status: row.status,
        assignee: row.assignee,
      });
      this.postSystem(
        `⏰ 任務 ${row.id}「${row.title}」（${agents[row.assignee].name}）租約已過期，已自動釋放執行權，請監督者決定重派或取消。`
      );
    }

    this.broadcast('tasks', this.getTasks());
    await this.scheduleNextLeaseAlarm();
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

  private updateMeta(fields: Partial<{
    room_id: string;
    title: string;
    topic: string;
    mode: RoomMode;
    phase: RoomPhase;
    next_speaker: AgentId | null;
    turn_seq: number;
    single_target_mode: number;
    ai_turns_used: number;
    max_ai_turns: number;
    exec_pings_used: number;
    max_exec_pings: number;
    consecutive_passes: number;
    daily_dispatches_used: number;
    max_daily_dispatches: number;
    lease_minutes: number;
  }>): void {
    const current = this.getMetaRow();
    const now = Date.now();
    this.sql.exec(
      `UPDATE room_meta SET
        room_id = ?,
        title = ?,
        topic = ?,
        mode = ?,
        phase = ?,
        next_speaker = ?,
        turn_seq = ?,
        single_target_mode = ?,
        ai_turns_used = ?,
        max_ai_turns = ?,
        exec_pings_used = ?,
        max_exec_pings = ?,
        consecutive_passes = ?,
        daily_dispatches_used = ?,
        max_daily_dispatches = ?,
        lease_minutes = ?,
        updated_at = ?
       WHERE id = 1`,
      fields.room_id ?? current.room_id,
      fields.title ?? current.title,
      fields.topic ?? current.topic,
      fields.mode ?? current.mode,
      fields.phase ?? current.phase,
      fields.next_speaker !== undefined ? fields.next_speaker : current.next_speaker,
      fields.turn_seq ?? current.turn_seq,
      fields.single_target_mode ?? current.single_target_mode,
      fields.ai_turns_used ?? current.ai_turns_used,
      fields.max_ai_turns ?? current.max_ai_turns,
      fields.exec_pings_used ?? current.exec_pings_used,
      fields.max_exec_pings ?? current.max_exec_pings,
      fields.consecutive_passes ?? current.consecutive_passes,
      fields.daily_dispatches_used ?? current.daily_dispatches_used,
      fields.max_daily_dispatches ?? current.max_daily_dispatches,
      fields.lease_minutes ?? current.lease_minutes,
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
    const now = Date.now();

    if (meta.phase === 'PAUSED') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000 };
    }

    if (meta.phase === 'AWAITING_CONFIRM') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 15_000 };
    }

    if (meta.phase === 'IDLE') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000 };
    }

    if (meta.phase === 'DISCUSSING') {
      if (meta.mode === 'dispatch_only') {
        return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000 };
      }
      if (meta.next_speaker === agent && agentRow.handled_turn_seq < meta.turn_seq) {
        return {
          should_wake: true,
          wake_reason: 'your_turn_to_discuss',
          wake_key: `discuss:${meta.turn_seq}`,
          suggested_poll_ms: 2_000,
        };
      }
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 2_500 };
    }

    // EXECUTING phase: only verified, scope_hash-intact tasks trigger execution
    const assignedTasks = tasks.filter(
      (t) =>
        t.assignee === agent &&
        t.status === 'assigned' &&
        t.confirmed_by_supervisor &&
        t.confirmed_scope_hash === t.scope_hash
    );
    if (assignedTasks.length > 0) {
      return {
        should_wake: true,
        wake_reason: 'assigned_tasks_pending',
        wake_key: `assigned:${assignedTasks.map((t) => `${t.id}:${t.scope_hash.slice(0, 8)}`).join(',')}`,
        suggested_poll_ms: 3_000,
      };
    }

    const reviewTasks = tasks.filter(
      (t) => t.reviewer === agent && t.status === 'review' && t.confirmed_by_supervisor
    );
    if (reviewTasks.length > 0) {
      return {
        should_wake: true,
        wake_reason: 'peer_review_requested',
        wake_key: `review:${reviewTasks.map((t) => `${t.id}:${t.updated_at}`).join(',')}`,
        suggested_poll_ms: 3_000,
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
        suggested_poll_ms: 3_000,
      };
    }

    if (meta.mode !== 'dispatch_only') {
      const peerDirectMsgs = unreadMessages.filter(
        (m) => m.sender === peer && m.target === agent && m.kind !== 'pass'
      );
      if (peerDirectMsgs.length > 0 && meta.exec_pings_used < meta.max_exec_pings) {
        const latestId = peerDirectMsgs[peerDirectMsgs.length - 1].id;
        return {
          should_wake: true,
          wake_reason: 'peer_direct_mention',
          wake_key: `peer_msg:${latestId}`,
          suggested_poll_ms: 3_000,
        };
      }
    }

    // Back off polling interval during long quiet task execution to protect free-tier quota
    const quietExecMs = now - meta.updated_at > 60_000 ? 12_000 : 3_500;
    return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: quietExecMs };
  }

  private async handleCreateWsTicket(role: AuthRole): Promise<Response> {
    const now = Date.now();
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
      // ignore malformed frames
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
    if (role !== 'supervisor' && !this.checkAgentRateLimit(role)) {
      return errorResponse(
        `Agent rate limit exceeded (max ${AGENT_MSG_RATE_LIMIT} messages/min)`,
        429,
        'RATE_LIMITED'
      );
    }

    const body = (await request.json().catch(() => null)) as {
      content?: string;
      kind?: MessageKind;
      target?: MessageTarget;
      client_msg_id?: string;
      ready_for_confirm?: boolean;
      proposed_tasks?: Array<{
        title: string;
        description?: string;
        forbidden?: string;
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

    if (role === 'supervisor' && content.startsWith('/')) {
      const cmdRes = await this.handleSupervisorSlashCommand(content);
      if (cmdRes) return cmdRes;
    }

    const meta = this.getMetaRow();
    const agents = this.getAgentRows();
    const target = detectMentionTarget(
      content,
      { muse_a: agents.muse_a.name, muse_b: agents.muse_b.name },
      body.target
    );
    const senderName = role === 'supervisor' ? '監督者' : agents[role].name;

    if (role !== 'supervisor' && meta.phase === 'PAUSED') {
      return errorResponse('Room is paused by supervisor', 409, 'ROOM_PAUSED');
    }

    if (role !== 'supervisor' && kind === 'pass') {
      this.touchAgentPresence(role, { state: 'idle', forcePersist: true });
      this.sql.exec(`UPDATE agents SET handled_turn_seq = ? WHERE id = ?`, meta.turn_seq, role);

      if (meta.phase === 'DISCUSSING' && meta.next_speaker === role) {
        const nextPasses = meta.consecutive_passes + 1;
        const hasProposedTasks = this.getTasks().some((t) => t.status === 'proposed');

        if (
          nextPasses >= 2 ||
          meta.ai_turns_used >= 2 ||
          hasProposedTasks ||
          meta.single_target_mode === 1
        ) {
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

    const createdTasks: TaskItem[] = [];
    if (Array.isArray(body.proposed_tasks) && body.proposed_tasks.length > 0) {
      for (const raw of body.proposed_tasks.slice(0, 10)) {
        if (!raw.title || (raw.assignee !== 'muse_a' && raw.assignee !== 'muse_b')) continue;
        const created = await this.createTaskRecord({
          title: raw.title.trim(),
          description: (raw.description || '').trim(),
          forbidden: (raw.forbidden || '').trim(),
          assignee: raw.assignee,
          reviewer: raw.reviewer ?? otherAgent(raw.assignee),
          proposed_by: role,
          deliverable: (raw.deliverable || '').trim(),
          confirmed: false,
        });
        createdTasks.push(created);
      }
    }

    if (role === 'supervisor') {
      const updatedTopic = meta.topic || content.slice(0, 120);

      if (meta.mode === 'dispatch_only') {
        // In strict dispatch-only mode, chat messages NEVER wake AI discussion loops
        this.updateMeta({ topic: updatedTopic });
      } else if (meta.phase === 'EXECUTING') {
        this.updateMeta({ topic: updatedTopic });
      } else {
        const firstSpeaker: AgentId = target === 'muse_b' ? 'muse_b' : 'muse_a';
        const singleMode = target === 'muse_a' || target === 'muse_b' ? 1 : 0;
        const resetTurns =
          meta.phase === 'IDLE' || meta.phase === 'AWAITING_CONFIRM' || meta.phase === 'PAUSED';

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
      this.touchAgentPresence(role, {
        state: meta.phase === 'EXECUTING' ? 'working' : 'idle',
        cursorMsgId: message.id,
        forcePersist: true,
      });
      this.sql.exec(`UPDATE agents SET handled_turn_seq = ? WHERE id = ?`, meta.turn_seq, role);

      if (meta.phase === 'DISCUSSING' && meta.mode !== 'dispatch_only') {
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
          const hasDraft = this.getTasks().some((t) => t.status === 'proposed');
          this.updateMeta({
            phase: hasDraft ? 'AWAITING_CONFIRM' : 'IDLE',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
        } else {
          this.updateMeta({
            next_speaker: peer,
            turn_seq: meta.turn_seq + 1,
            ai_turns_used: nextTurns,
            single_target_mode: 0,
            consecutive_passes: 0,
          });
        }
      } else if (meta.phase === 'EXECUTING' && meta.mode !== 'dispatch_only') {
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

  private async handleSupervisorSlashCommand(content: string): Promise<Response | null> {
    const parts = content.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    if (cmd === '/stop' || cmd === '/pause') return this.handlePause();
    if (cmd === '/resume') {
      const targetArg = parts[1]?.toLowerCase();
      const speaker: AgentId = targetArg === 'muse_b' || targetArg === 'b' ? 'muse_b' : 'muse_a';
      return this.handleResume(speaker);
    }
    if (cmd === '/go' || cmd === '/confirm') return this.handleConfirmTasks();
    if (cmd === '/more') return this.handleExtendTurns(clampInt(parts[1] ?? 4, 1, 12, 4));
    return null;
  }

  private async createTaskRecord(input: {
    title: string;
    description: string;
    forbidden: string;
    assignee: AgentId;
    reviewer: AgentId | 'supervisor' | null;
    proposed_by: SenderId;
    deliverable: string;
    confirmed: boolean;
  }): Promise<TaskItem> {
    const id = this.nextTaskId();
    const now = Date.now();
    const meta = this.getMetaRow();
    const scopeHash = await computeTaskScopeHash({
      title: input.title,
      description: input.description,
      forbidden: input.forbidden,
      deliverable: input.deliverable,
      assignee: input.assignee,
    });
    const status: TaskStatus = input.confirmed ? 'assigned' : 'proposed';
    const leaseExpiresAt = input.confirmed ? now + meta.lease_minutes * 60_000 : null;

    this.sql.exec(
      `INSERT INTO tasks (
        id, title, description, forbidden, assignee, reviewer, status, proposed_by,
        confirmed_by_supervisor, scope_hash, confirmed_scope_hash, lease_expires_at,
        deliverable, progress_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      id,
      input.title,
      input.description,
      input.forbidden,
      input.assignee,
      input.reviewer,
      status,
      input.proposed_by,
      input.confirmed ? 1 : 0,
      scopeHash,
      input.confirmed ? scopeHash : null,
      leaseExpiresAt,
      input.deliverable,
      now,
      now
    );

    const task = this.getTaskById(id)!;
    this.recordAudit(input.proposed_by, input.confirmed ? 'task_created_confirmed' : 'task_proposed', id, {
      assignee: input.assignee,
      scope_hash: scopeHash,
    });
    if (input.confirmed) {
      await this.scheduleNextLeaseAlarm();
    }
    this.broadcast('tasks', this.getTasks());
    return task;
  }

  private async handleCreateTask(request: Request, role: AuthRole): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      title?: string;
      description?: string;
      forbidden?: string;
      assignee?: AgentId;
      reviewer?: AgentId | 'supervisor' | null;
      deliverable?: string;
      confirm_immediately?: boolean;
    } | null;

    if (!body || !body.title?.trim()) return errorResponse('Task title is required');
    if (body.assignee !== 'muse_a' && body.assignee !== 'muse_b') {
      return errorResponse('Task assignee must be muse_a or muse_b');
    }

    const confirmNow = role === 'supervisor' && Boolean(body.confirm_immediately);
    const meta = this.getMetaRow();
    if (confirmNow && meta.daily_dispatches_used + 1 > meta.max_daily_dispatches) {
      return errorResponse(
        `已達每日派單上限（${meta.daily_dispatches_used}/${meta.max_daily_dispatches}），請於設定調整上限後再派單。`,
        429,
        'DAILY_DISPATCH_LIMIT'
      );
    }

    const task = await this.createTaskRecord({
      title: body.title.trim(),
      description: (body.description || '').trim(),
      forbidden: (body.forbidden || '').trim(),
      assignee: body.assignee,
      reviewer: body.reviewer !== undefined ? body.reviewer : otherAgent(body.assignee),
      proposed_by: role,
      deliverable: (body.deliverable || '').trim(),
      confirmed: confirmNow,
    });

    if (confirmNow) {
      const agents = this.getAgentRows();
      this.updateMeta({
        phase: 'EXECUTING',
        next_speaker: null,
        daily_dispatches_used: meta.daily_dispatches_used + 1,
      });
      this.postSystem(
        `監督者直接指派任務 ${task.id}「${task.title}」給 ${agents[task.assignee].name}（scope #${task.scope_hash.slice(0, 8)}），開始執行。`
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
    if (!existing) return errorResponse(`Task ${taskId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => null)) as {
      title?: string;
      description?: string;
      forbidden?: string;
      assignee?: AgentId;
      reviewer?: AgentId | 'supervisor' | null;
      status?: TaskStatus;
      deliverable?: string;
      progress_note?: string;
    } | null;

    if (!body) return errorResponse('Invalid JSON payload');

    const nextTitle = body.title !== undefined ? body.title.trim() || existing.title : existing.title;
    const nextDesc = body.description !== undefined ? body.description.trim() : existing.description;
    const nextForbidden = body.forbidden !== undefined ? body.forbidden.trim() : existing.forbidden;
    const nextAssignee: AgentId =
      body.assignee === 'muse_a' || body.assignee === 'muse_b' ? body.assignee : existing.assignee;
    const nextReviewer = body.reviewer !== undefined ? body.reviewer : existing.reviewer;
    const nextDeliverable =
      body.deliverable !== undefined ? body.deliverable.trim() : existing.deliverable;
    const nextNote =
      body.progress_note !== undefined ? body.progress_note.trim() : existing.progress_note;

    const scopeFieldsModified =
      nextTitle !== existing.title ||
      nextDesc !== existing.description ||
      nextForbidden !== existing.forbidden ||
      nextDeliverable !== existing.deliverable ||
      nextAssignee !== existing.assignee;

    // P1-1 Hard Lock: Agents can NEVER mutate scope fields on a confirmed task!
    if (role !== 'supervisor') {
      if (existing.confirmed_by_supervisor) {
        if (scopeFieldsModified || (body.reviewer !== undefined && body.reviewer !== existing.reviewer)) {
          return errorResponse(
            'Confirmed task scope is locked (scope_hash protected); agents may only update status and progress_note.',
            403,
            'SCOPE_LOCKED'
          );
        }
        const isAssignee = existing.assignee === role;
        const isReviewer = existing.reviewer === role;
        if (!isAssignee && !isReviewer) {
          return errorResponse('You are neither assignee nor reviewer of this task', 403, 'FORBIDDEN');
        }
        if (body.status && ['proposed', 'assigned', 'expired'].includes(body.status)) {
          return errorResponse('Agents cannot revert confirmed task assignment', 403, 'FORBIDDEN');
        }
        if (
          !isAssignee &&
          isReviewer &&
          body.status &&
          !['done', 'in_progress', 'blocked'].includes(body.status)
        ) {
          return errorResponse(
            'Reviewer can only approve (done), request changes (in_progress), or flag blocked',
            403,
            'FORBIDDEN'
          );
        }
      } else {
        if (body.status && body.status !== 'proposed') {
          return errorResponse('Only supervisor can confirm or start a proposed task', 403, 'FORBIDDEN');
        }
      }
    }

    const validStatuses: TaskStatus[] = [
      'proposed',
      'assigned',
      'in_progress',
      'review',
      'done',
      'blocked',
      'expired',
    ];
    let nextStatus: TaskStatus =
      body.status && validStatuses.includes(body.status) ? body.status : existing.status;

    const nextScopeHash = await computeTaskScopeHash({
      title: nextTitle,
      description: nextDesc,
      forbidden: nextForbidden,
      deliverable: nextDeliverable,
      assignee: nextAssignee,
    });

    const now = Date.now();
    const meta = this.getMetaRow();

    let nextConfirmed = existing.confirmed_by_supervisor ? 1 : 0;
    let nextConfirmedScopeHash = existing.confirmed_scope_hash;
    let nextLeaseExpiresAt = existing.lease_expires_at;
    let scopeInvalidated = false;

    // P1-1 Content-bound Confirmation: if Supervisor edits scope of a confirmed task,
    // invalidate prior confirmation so agent cannot execute under an outdated approval!
    if (role === 'supervisor' && existing.confirmed_by_supervisor && scopeFieldsModified) {
      nextConfirmed = 0;
      nextConfirmedScopeHash = null;
      nextStatus = 'proposed';
      nextLeaseExpiresAt = null;
      scopeInvalidated = true;
    } else if (role === 'supervisor' && nextStatus === 'assigned' && !existing.confirmed_by_supervisor) {
      nextConfirmed = 1;
      nextConfirmedScopeHash = nextScopeHash;
      nextLeaseExpiresAt = now + meta.lease_minutes * 60_000;
    } else if (['done', 'blocked', 'expired', 'proposed'].includes(nextStatus)) {
      nextLeaseExpiresAt = null;
    } else if (nextStatus === 'in_progress' && existing.confirmed_by_supervisor) {
      // Refresh lease window when agent actively starts working
      nextLeaseExpiresAt = now + meta.lease_minutes * 60_000;
    }

    this.sql.exec(
      `UPDATE tasks SET
        title = ?, description = ?, forbidden = ?, assignee = ?, reviewer = ?, status = ?,
        confirmed_by_supervisor = ?, scope_hash = ?, confirmed_scope_hash = ?, lease_expires_at = ?,
        deliverable = ?, progress_note = ?, updated_at = ?
       WHERE id = ?`,
      nextTitle,
      nextDesc,
      nextForbidden,
      nextAssignee,
      nextReviewer,
      nextStatus,
      nextConfirmed,
      nextScopeHash,
      nextConfirmedScopeHash,
      nextLeaseExpiresAt,
      nextDeliverable,
      nextNote,
      now,
      taskId
    );

    const updated = this.getTaskById(taskId)!;
    const allTasks = this.getTasks();
    this.broadcast('tasks', allTasks);
    await this.scheduleNextLeaseAlarm();

    const agents = this.getAgentRows();

    if (scopeInvalidated) {
      this.recordAudit('supervisor', 'scope_changed_confirmation_invalidated', taskId, {
        old_scope_hash: existing.scope_hash,
        new_scope_hash: nextScopeHash,
      });
      this.updateMeta({ phase: 'AWAITING_CONFIRM', next_speaker: null });
      this.postSystem(
        `⚠️ 任務 ${taskId} 範圍內容已變更（scope #${existing.scope_hash.slice(0, 8)} → #${nextScopeHash.slice(0, 8)}），原確認自動失效並退回草案，請重新確認後再派單。`
      );
      return jsonResponse({
        ok: true,
        scope_invalidated: true,
        task: updated,
        tasks: allTasks,
        room: this.buildRoomState(),
      });
    }

    if (nextStatus !== existing.status) {
      this.recordAudit(role, `status_${nextStatus}`, taskId, {
        from: existing.status,
        to: nextStatus,
        note: nextNote,
      });
    }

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
    if (role !== 'supervisor') return errorResponse('Only supervisor can delete tasks', 403, 'FORBIDDEN');
    const existing = this.getTaskById(taskId);
    if (!existing) return errorResponse(`Task ${taskId} not found`, 404, 'NOT_FOUND');

    this.sql.exec(`DELETE FROM tasks WHERE id = ?`, taskId);
    this.recordAudit('supervisor', 'task_deleted', taskId, { title: existing.title });
    const tasks = this.getTasks();
    this.broadcast('tasks', tasks);
    return jsonResponse({ ok: true, deleted: taskId, tasks });
  }

  private async handleConfirmTasks(): Promise<Response> {
    const tasks = this.getTasks();
    const proposed = tasks.filter((t) => t.status === 'proposed');
    if (proposed.length === 0) {
      return errorResponse(
        '目前沒有待確認的分工草案，請先新增或請 Muse 提出草案。',
        400,
        'NO_PROPOSED_TASKS'
      );
    }

    const meta = this.getMetaRow();
    if (meta.daily_dispatches_used + proposed.length > meta.max_daily_dispatches) {
      return errorResponse(
        `本次派單（${proposed.length} 項）將超過每日上限（已用 ${meta.daily_dispatches_used}/${meta.max_daily_dispatches}）。`,
        429,
        'DAILY_DISPATCH_LIMIT'
      );
    }

    const now = Date.now();
    const leaseExpiresAt = now + meta.lease_minutes * 60_000;

    for (const t of proposed) {
      const hash = await computeTaskScopeHash({
        title: t.title,
        description: t.description,
        forbidden: t.forbidden,
        deliverable: t.deliverable,
        assignee: t.assignee,
      });
      this.sql.exec(
        `UPDATE tasks SET
          status = 'assigned',
          confirmed_by_supervisor = 1,
          scope_hash = ?,
          confirmed_scope_hash = ?,
          lease_expires_at = ?,
          updated_at = ?
         WHERE id = ?`,
        hash,
        hash,
        leaseExpiresAt,
        now,
        t.id
      );
      this.recordAudit('supervisor', 'task_confirmed_dispatched', t.id, {
        assignee: t.assignee,
        scope_hash: hash,
        lease_expires_at: leaseExpiresAt,
      });
    }

    const updatedTasks = this.getTasks();
    const agents = this.getAgentRows();
    const aCount = proposed.filter((t) => t.assignee === 'muse_a').length;
    const bCount = proposed.filter((t) => t.assignee === 'muse_b').length;

    this.updateMeta({
      phase: 'EXECUTING',
      next_speaker: null,
      exec_pings_used: 0,
      consecutive_passes: 0,
      daily_dispatches_used: meta.daily_dispatches_used + proposed.length,
    });

    await this.scheduleNextLeaseAlarm();
    this.broadcast('tasks', updatedTasks);
    this.postSystem(
      `✅ 監督者已確認並鎖定 ${proposed.length} 項分工範圍（${agents.muse_a.name}: ${aCount} 項、${agents.muse_b.name}: ${bCount} 項，租約 ${meta.lease_minutes} 分鐘），正式進入平行執行！`,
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
    this.recordAudit('supervisor', 'room_paused', null, null);
    this.postSystem('🛑 監督者已暫停戰情室，兩台 Muse 均進入靜止待命。');
    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private handleResume(speaker: AgentId = 'muse_a'): Response {
    const meta = this.getMetaRow();
    const hasConfirmedActive = this.getTasks().some(
      (t) =>
        t.confirmed_by_supervisor && ['assigned', 'in_progress', 'review'].includes(t.status)
    );

    if (hasConfirmedActive) {
      this.updateMeta({ phase: 'EXECUTING', next_speaker: null });
      this.recordAudit('supervisor', 'room_resumed', null, { phase: 'EXECUTING' });
      this.postSystem('▶ 監督者已恢復戰情室，回到「平行執行」階段。');
    } else if (meta.mode === 'dispatch_only') {
      this.updateMeta({ phase: 'IDLE', next_speaker: null });
      this.recordAudit('supervisor', 'room_resumed', null, { phase: 'IDLE' });
      this.postSystem('▶ 監督者已恢復戰情室（目前為純派單模式，待機中）。');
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
      this.recordAudit('supervisor', 'room_resumed', null, { phase: 'DISCUSSING', speaker });
      this.postSystem(`▶ 監督者已恢復討論，由 ${agents[speaker].name} 接續發言。`);
    }
    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private handleExtendTurns(extra: number): Response {
    const meta = this.getMetaRow();
    if (meta.mode === 'dispatch_only') {
      return errorResponse('目前為純派單模式，請先切換回「討論＋派單」模式。', 400);
    }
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
      mode?: RoomMode;
      max_ai_turns?: number;
      max_exec_pings?: number;
      max_daily_dispatches?: number;
      lease_minutes?: number;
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
    const nextMode: RoomMode =
      body.mode === 'dispatch_only' || body.mode === 'discuss_and_dispatch'
        ? body.mode
        : meta.mode;

    const modeSwitchedToDispatchOnly =
      nextMode === 'dispatch_only' && meta.mode !== 'dispatch_only' && meta.phase === 'DISCUSSING';

    this.updateMeta({
      title: body.title?.trim() || meta.title,
      topic: body.topic !== undefined ? body.topic.trim() : meta.topic,
      mode: nextMode,
      phase: modeSwitchedToDispatchOnly ? 'IDLE' : meta.phase,
      next_speaker: modeSwitchedToDispatchOnly ? null : meta.next_speaker,
      max_ai_turns:
        body.max_ai_turns !== undefined
          ? clampInt(body.max_ai_turns, 2, 30, meta.max_ai_turns)
          : meta.max_ai_turns,
      max_exec_pings:
        body.max_exec_pings !== undefined
          ? clampInt(body.max_exec_pings, 0, 20, meta.max_exec_pings)
          : meta.max_exec_pings,
      max_daily_dispatches:
        body.max_daily_dispatches !== undefined
          ? clampInt(body.max_daily_dispatches, 1, 200, meta.max_daily_dispatches)
          : meta.max_daily_dispatches,
      lease_minutes:
        body.lease_minutes !== undefined
          ? clampInt(body.lease_minutes, 5, 1440, meta.lease_minutes)
          : meta.lease_minutes,
    });

    if (body.mode && body.mode !== meta.mode) {
      this.recordAudit('supervisor', 'room_mode_changed', null, { from: meta.mode, to: nextMode });
      this.postSystem(
        nextMode === 'dispatch_only'
          ? '🔒 監督者已切換為「純派單模式」（停止 AI 討論互聊，僅執行已確認派單）。'
          : '💬 監督者已切換為「討論＋派單模式」（允許受控即時討論與確認分工）。'
      );
    }

    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private async handleNewTopic(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as {
      topic?: string;
      clear_done_tasks?: boolean;
    };

    if (body.clear_done_tasks) {
      this.sql.exec(`DELETE FROM tasks WHERE status IN ('done', 'expired')`);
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

    this.recordAudit('supervisor', 'new_topic', null, { topic: topicText });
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
    const meta = this.getMetaRow();

    const resp: PollResponse = {
      ok: true,
      agent,
      server_time: Date.now(),
      room: this.buildRoomState(),
      should_wake: decision.should_wake,
      wake_reason: decision.wake_reason,
      wake_key: decision.wake_key,
      suggested_poll_ms: decision.suggested_poll_ms,
      unread_messages: meta.mode === 'dispatch_only' ? [] : unread,
      my_tasks: myTasks,
    };

    if (decision.should_wake) {
      // In dispatch_only mode, minimize exposure: only deliver task board, not full chat history
      if (meta.mode !== 'dispatch_only') {
        resp.recent_context = this.getMessages(25);
      }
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

    const roomIdHeader = request.headers.get('X-WarRoom-Room-Id');
    if (roomIdHeader) {
      const meta = this.getMetaRow();
      if (meta.room_id !== roomIdHeader) {
        this.sql.exec(`UPDATE room_meta SET room_id = ? WHERE id = 1`, roomIdHeader);
      }
    }

    if (path === '/api/ws') {
      const ticket = url.searchParams.get('ticket');
      let role = request.headers.get('X-WarRoom-Role') as AuthRole | null;
      if (!role && ticket) role = this.consumeWsTicket(ticket);
      if (!role) return errorResponse('Invalid or expired WebSocket ticket', 401, 'UNAUTHORIZED');
      return this.handleWebSocketUpgrade(request, role);
    }

    const role = request.headers.get('X-WarRoom-Role') as AuthRole | null;
    if (!role) return errorResponse('Missing authenticated role', 401, 'UNAUTHORIZED');

    if (path === '/api/ws-ticket' && method === 'POST') return this.handleCreateWsTicket(role);

    if (path === '/api/snapshot' && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 10, 300, 120);
      const snap = this.getSnapshot(limit);
      if (role !== 'supervisor' && snap.room.mode === 'dispatch_only') {
        snap.messages = [];
      }
      return jsonResponse({ ok: true, role, ...snap });
    }

    if (path === '/api/poll' && method === 'GET') {
      if (role === 'supervisor') {
        return errorResponse('Poll endpoint is for Muse agents; use /api/snapshot or /api/ws for supervisor', 400);
      }
      return this.handlePoll(url, role);
    }

    if (path === '/api/agent/state' && method === 'POST') {
      if (role === 'supervisor') return errorResponse('Only Muse agents can report agent state', 403, 'FORBIDDEN');
      return this.handleAgentState(request, role);
    }

    if (path === '/api/messages' && method === 'GET') {
      const meta = this.getMetaRow();
      if (role !== 'supervisor' && meta.mode === 'dispatch_only') {
        return jsonResponse({ ok: true, messages: [] });
      }
      const since = Math.max(0, Number(url.searchParams.get('since') || '0') || 0);
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
      return jsonResponse({ ok: true, messages: this.getMessages(limit, since) });
    }

    if (path === '/api/messages' && method === 'POST') return this.handlePostMessage(request, role);

    if (path === '/api/tasks' && method === 'GET') return jsonResponse({ ok: true, tasks: this.getTasks() });
    if (path === '/api/tasks' && method === 'POST') return this.handleCreateTask(request, role);

    const taskMatch = path.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)$/);
    if (taskMatch) {
      const taskId = taskMatch[1];
      if (method === 'PATCH') return this.handleUpdateTask(request, taskId, role);
      if (method === 'DELETE') return this.handleDeleteTask(taskId, role);
    }

    // Supervisor-only control & governance endpoints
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
    if (path === '/api/audit' && method === 'GET') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const limit = clampInt(url.searchParams.get('limit'), 1, 500, 100);
      return jsonResponse({ ok: true, events: this.getAuditEvents(limit) });
    }
    if (path === '/api/export' && method === 'GET') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return jsonResponse({
        ok: true,
        exported_at: new Date().toISOString(),
        ...this.getSnapshot(1000),
        audit_events: this.getAuditEvents(500),
      });
    }

    return errorResponse(`Route not found: ${method} ${path}`, 404, 'NOT_FOUND');
  }
}

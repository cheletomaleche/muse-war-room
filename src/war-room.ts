import { DurableObject } from 'cloudflare:workers';
import {
  clampInt,
  computeTaskScopeHash,
  computeTokenFingerprint,
  detectMentionTarget,
  errorResponse,
  fingerprintFromHash,
  generateHighEntropyToken,
  isUsableSecret,
  jsonResponse,
  nextParticipant,
  normalizeAgentColor,
  sanitizeAgentId,
  sha256Hex,
  timingSafeEquals,
  utcDayKey,
} from './room-utils';
import type {
  AgentActivityState,
  AgentColor,
  AgentId,
  AgentPresence,
  AuditEvent,
  AuthRole,
  ChatMessage,
  Env,
  MessageKind,
  MessageReplyMeta,
  MessageTarget,
  PollResponse,
  RoomMode,
  RoomPhase,
  RoomSnapshot,
  RoomState,
  SecurityStatus,
  SenderId,
  TaskItem,
  TaskStatus,
  TopicSummary,
  UiTheme,
  WakeRequest,
  WakeStatus,
  ViewerIdentity,
} from './types';

const PRESENCE_OFFLINE_MS = 75_000;
const PRESENCE_FLUSH_MS = 25_000;
const AGENT_MSG_RATE_WINDOW_MS = 60_000;
const AGENT_MSG_RATE_LIMIT = 12;
const DEFAULT_TOPIC_ID = 'topic-main';
const DEFAULT_ROOM_TITLE = 'Muse Amigos';
const WAKE_EXPIRY_MS = 5 * 60_000;
const WAKE_REWAKE_HOOK_MS = 150_000;

const VALID_ROOM_MODES: RoomMode[] = [
  'discuss_and_dispatch',
  'brainstorm',
  'debate_review',
  'standup_sync',
  'dispatch_only',
];

const VALID_UI_THEMES: UiTheme[] = ['paper', 'midnight', 'sage', 'lavender'];

const MODE_GUIDANCE: Record<RoomMode, string> = {
  discuss_and_dispatch:
    '標準戰情模式：請與夥伴精簡討論、互補盲點，收斂後提出分工草案交監督者確認開工。',
  brainstorm:
    '腦力激盪模式：請積極發散提出多元想法、延伸他人靈感並比較不同切入角度，接近上限再整理候選行動方案。',
  debate_review:
    '紅藍攻防／審查模式：請扮演嚴格挑戰者，主動找出前一觀點的盲點、風險、成本陷阱與反例，協助監督者做出更穩健決策。',
  standup_sync:
    '輪流簡報同步模式：請用 3–5 點精簡回報你的進度、卡點與下一步，每位與會者輪流發言一次即自動收斂。',
  dispatch_only:
    '純派單模式：禁止自由互聊，僅處理已由監督者確認且 scope_hash 完好的任務卡。',
};

const MODE_SWITCH_NOTICE: Record<RoomMode, string> = {
  discuss_and_dispatch: '💬 已切換為「討論＋派單」（標準戰情：受控討論後提分工草案）。',
  brainstorm: '💡 已切換為「腦力激盪」（放寬發散輪次，鼓勵多元點子與創意延伸）。',
  debate_review: '⚔️ 已切換為「紅藍攻防／審查」（鼓勵反方挑錯、風險挑戰與邊界驗證）。',
  standup_sync: '📋 已切換為「輪流簡報同步」（每人精簡回報 1 輪即自動收斂）。',
  dispatch_only: '🔒 已切換為「純派單模式」（停止 AI 討論互聊，僅執行已確認派單）。',
};

interface RoomMetaRow {
  room_id: string;
  title: string;
  topic: string;
  active_topic_id: string;
  supervisor_name: string;
  supervisor_title: string;
  mode: RoomMode;
  ui_theme: UiTheme;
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

interface TopicRow {
  id: string;
  title: string;
  phase: RoomPhase;
  next_speaker: AgentId | null;
  turn_seq: number;
  single_target_mode: number;
  ai_turns_used: number;
  exec_pings_used: number;
  consecutive_passes: number;
  created_at: number;
  updated_at: number;
}

interface AgentRow {
  id: AgentId;
  name: string;
  role: string;
  color: AgentColor;
  enabled: number;
  state: AgentActivityState;
  last_seen_at: number | null;
  cursor_msg_id: number;
  handled_turn_seq: number;
  token_hash: string | null;
  token_fingerprint: string | null;
  token_updated_at: number | null;
  sort_order: number;
}

interface MessageRow {
  id: number;
  topic_id: string;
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
  topic_id: string;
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

interface WakeRow {
  id: number;
  topic_id: string;
  target: AgentId;
  requested_by: SenderId;
  requested_at: number;
  status: WakeStatus;
  hook_awake_at: number | null;
  read_at: number | null;
  replied_at: number | null;
  reply_message_id: number | null;
  expired_at: number | null;
  note: string | null;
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
  private liveSeenAt: Record<string, number> = {};
  private lastPersistedSeenAt: Record<string, number> = {};
  private agentRateWindow: Record<string, number[]> = {};
  private envFingerprints: {
    supervisor: string | null;
    muse_a: string | null;
    muse_b: string | null;
  } = {
    supervisor: null,
    muse_a: null,
    muse_b: null,
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
      await this.initEnvFingerprints();
    });
  }

  private async initEnvFingerprints(): Promise<void> {
    if (isUsableSecret(this.env.SUPERVISOR_TOKEN)) {
      this.envFingerprints.supervisor = await computeTokenFingerprint(
        this.env.SUPERVISOR_TOKEN.trim()
      );
    }
    if (isUsableSecret(this.env.MUSE_A_TOKEN)) {
      this.envFingerprints.muse_a = await computeTokenFingerprint(this.env.MUSE_A_TOKEN.trim());
    }
    if (isUsableSecret(this.env.MUSE_B_TOKEN)) {
      this.envFingerprints.muse_b = await computeTokenFingerprint(this.env.MUSE_B_TOKEN.trim());
    }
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
        active_topic_id TEXT NOT NULL DEFAULT 'topic-main',
        supervisor_name TEXT NOT NULL DEFAULT '監督者',
        supervisor_title TEXT NOT NULL DEFAULT '監督者',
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

      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'IDLE',
        next_speaker TEXT,
        turn_seq INTEGER NOT NULL DEFAULT 0,
        single_target_mode INTEGER NOT NULL DEFAULT 0,
        ai_turns_used INTEGER NOT NULL DEFAULT 0,
        exec_pings_used INTEGER NOT NULL DEFAULT 0,
        consecutive_passes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT 'teal',
        enabled INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'offline',
        last_seen_at INTEGER,
        cursor_msg_id INTEGER NOT NULL DEFAULT 0,
        handled_turn_seq INTEGER NOT NULL DEFAULT 0,
        token_hash TEXT,
        token_fingerprint TEXT,
        token_updated_at INTEGER,
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id TEXT NOT NULL DEFAULT 'topic-main',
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
        topic_id TEXT NOT NULL DEFAULT 'topic-main',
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

      CREATE TABLE IF NOT EXISTS wake_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id TEXT NOT NULL,
        target TEXT NOT NULL,
        requested_by TEXT NOT NULL DEFAULT 'supervisor',
        requested_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        hook_awake_at INTEGER,
        read_at INTEGER,
        replied_at INTEGER,
        reply_message_id INTEGER,
        expired_at INTEGER,
        note TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ws_tickets (
        ticket TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    // Forward-compatible migrations for existing SQLite Durable Objects
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN mode TEXT NOT NULL DEFAULT 'discuss_and_dispatch'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN ui_theme TEXT NOT NULL DEFAULT 'paper'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN daily_dispatches_day TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN daily_dispatches_used INTEGER NOT NULL DEFAULT 0`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN max_daily_dispatches INTEGER NOT NULL DEFAULT 20`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN lease_minutes INTEGER NOT NULL DEFAULT 60`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN active_topic_id TEXT NOT NULL DEFAULT 'topic-main'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN supervisor_name TEXT NOT NULL DEFAULT '監督者'`);
    this.safeAlter(`ALTER TABLE room_meta ADD COLUMN supervisor_title TEXT NOT NULL DEFAULT '監督者'`);

    this.safeAlter(`ALTER TABLE agents ADD COLUMN color TEXT NOT NULL DEFAULT 'teal'`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN token_hash TEXT`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN token_fingerprint TEXT`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN token_updated_at INTEGER`);
    this.safeAlter(`ALTER TABLE agents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);

    this.safeAlter(`ALTER TABLE messages ADD COLUMN topic_id TEXT NOT NULL DEFAULT 'topic-main'`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN topic_id TEXT NOT NULL DEFAULT 'topic-main'`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN forbidden TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN scope_hash TEXT NOT NULL DEFAULT ''`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN confirmed_scope_hash TEXT`);
    this.safeAlter(`ALTER TABLE tasks ADD COLUMN lease_expires_at INTEGER`);
    this.safeAlter(`ALTER TABLE wake_requests ADD COLUMN expired_at INTEGER`);

    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_messages_topic ON messages(topic_id, id)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_topic ON tasks(topic_id, seq)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_wake_topic_target ON wake_requests(topic_id, target, status, id)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_wake_target_status ON wake_requests(target, status, requested_at)`);

    const now = Date.now();
    const today = utcDayKey(now);
    const existingMeta = this.sql.exec(`SELECT * FROM room_meta WHERE id = 1`).toArray() as unknown as RoomMetaRow[];
    if (existingMeta.length === 0) {
      this.sql.exec(
        `INSERT INTO room_meta (
          id, room_id, title, topic, active_topic_id, supervisor_name, supervisor_title,
          mode, ui_theme, phase, next_speaker, turn_seq, single_target_mode,
          ai_turns_used, max_ai_turns, exec_pings_used, max_exec_pings, consecutive_passes,
          daily_dispatches_day, daily_dispatches_used, max_daily_dispatches, lease_minutes, updated_at
        ) VALUES (1, ?, ?, '主戰情室', ?, '監督者', '監督者', 'discuss_and_dispatch', 'paper', 'IDLE', NULL, 0, 0, 0, 6, 0, 6, 0, ?, 0, 20, 60, ?)`,
        this.env.DEFAULT_ROOM_ID || 'main',
        DEFAULT_ROOM_TITLE,
        DEFAULT_TOPIC_ID,
        today,
        now
      );
    } else if (
      existingMeta[0].title === 'Muse 雙代理協作戰情室' ||
      existingMeta[0].title === 'Muse 協作戰情室'
    ) {
      this.sql.exec(`UPDATE room_meta SET title = ? WHERE id = 1`, DEFAULT_ROOM_TITLE);
    }

    const existingTopics = this.sql.exec(`SELECT id FROM topics LIMIT 1`).toArray();
    if (existingTopics.length === 0) {
      const m = this.sql.exec(`SELECT * FROM room_meta WHERE id = 1`).toArray()[0] as unknown as RoomMetaRow;
      const initialTitle = m?.topic?.trim() || '主戰情室';
      this.sql.exec(
        `INSERT INTO topics (
          id, title, phase, next_speaker, turn_seq, single_target_mode,
          ai_turns_used, exec_pings_used, consecutive_passes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        DEFAULT_TOPIC_ID,
        initialTitle,
        m?.phase || 'IDLE',
        m?.next_speaker ?? null,
        m?.turn_seq ?? 0,
        m?.single_target_mode ?? 0,
        m?.ai_turns_used ?? 0,
        m?.exec_pings_used ?? 0,
        m?.consecutive_passes ?? 0,
        now,
        now
      );
      this.sql.exec(`UPDATE room_meta SET active_topic_id = ? WHERE id = 1`, DEFAULT_TOPIC_ID);
    }

    // Backfill legacy rows with empty/null topic_id
    this.sql.exec(`UPDATE messages SET topic_id = ? WHERE topic_id IS NULL OR topic_id = ''`, DEFAULT_TOPIC_ID);
    this.sql.exec(`UPDATE tasks SET topic_id = ? WHERE topic_id IS NULL OR topic_id = ''`, DEFAULT_TOPIC_ID);

    const agentAName = this.env.DEFAULT_MUSE_A_NAME || 'Muse A';
    const agentARole = this.env.DEFAULT_MUSE_A_ROLE || '主協調 / 架構與整合';
    const agentBName = this.env.DEFAULT_MUSE_B_NAME || 'Muse B';
    const agentBRole = this.env.DEFAULT_MUSE_B_ROLE || '深挖研究 / 挑戰與複核';

    this.sql.exec(
      `INSERT OR IGNORE INTO agents (id, name, role, color, enabled, state, last_seen_at, cursor_msg_id, handled_turn_seq, sort_order)
       VALUES ('muse_a', ?, ?, 'teal', 1, 'offline', NULL, 0, 0, 1)`,
      agentAName,
      agentARole
    );
    this.sql.exec(
      `INSERT OR IGNORE INTO agents (id, name, role, color, enabled, state, last_seen_at, cursor_msg_id, handled_turn_seq, sort_order)
       VALUES ('muse_b', ?, ?, 'amber', 1, 'offline', NULL, 0, 0, 2)`,
      agentBName,
      agentBRole
    );

    // Ensure upgraded v1 muse_b gets contrasting amber color instead of default teal
    this.sql.exec(`UPDATE agents SET color = 'amber', sort_order = 2 WHERE id = 'muse_b' AND color = 'teal' AND sort_order = 0`);
    this.sql.exec(`UPDATE agents SET sort_order = 1 WHERE id = 'muse_a' AND sort_order = 0`);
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
    if (!row.active_topic_id) {
      row.active_topic_id = DEFAULT_TOPIC_ID;
    }
    if (!row.supervisor_name) row.supervisor_name = '監督者';
    if (!row.supervisor_title) row.supervisor_title = '監督者';
    return row;
  }

  private getTopicRows(): TopicRow[] {
    return this.sql
      .exec(`SELECT * FROM topics ORDER BY created_at ASC`)
      .toArray() as unknown as TopicRow[];
  }

  private getTopicRow(topicId: string): TopicRow | null {
    const rows = this.sql
      .exec(`SELECT * FROM topics WHERE id = ?`, topicId)
      .toArray() as unknown as TopicRow[];
    return rows.length > 0 ? rows[0] : null;
  }

  private resolveTopicRow(requestedTopicId?: string | null): TopicRow {
    if (requestedTopicId) {
      const found = this.getTopicRow(requestedTopicId);
      if (found) return found;
    }
    const meta = this.getMetaRow();
    const active = this.getTopicRow(meta.active_topic_id);
    if (active) return active;
    const all = this.getTopicRows();
    if (all.length > 0) {
      this.sql.exec(`UPDATE room_meta SET active_topic_id = ? WHERE id = 1`, all[0].id);
      return all[0];
    }
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO topics (id, title, phase, next_speaker, turn_seq, single_target_mode, ai_turns_used, exec_pings_used, consecutive_passes, created_at, updated_at)
       VALUES (?, '主戰情室', 'IDLE', NULL, 0, 0, 0, 0, 0, ?, ?)`,
      DEFAULT_TOPIC_ID,
      now,
      now
    );
    this.sql.exec(`UPDATE room_meta SET active_topic_id = ? WHERE id = 1`, DEFAULT_TOPIC_ID);
    return this.getTopicRow(DEFAULT_TOPIC_ID)!;
  }

  private getAgentRowList(): AgentRow[] {
    return this.sql
      .exec(`SELECT * FROM agents ORDER BY sort_order ASC, id ASC`)
      .toArray() as unknown as AgentRow[];
  }

  private getAgentRows(): Record<AgentId, AgentRow> {
    const map: Record<AgentId, AgentRow> = {};
    for (const r of this.getAgentRowList()) {
      map[r.id] = r;
    }
    return map;
  }

  private getEnabledAgentRows(): AgentRow[] {
    return this.getAgentRowList().filter((r) => r.enabled === 1);
  }

  private getEnabledAgentIds(): AgentId[] {
    return this.getEnabledAgentRows().map((r) => r.id);
  }

  private getEnvFallbackToken(agentId: AgentId): string | null {
    if (agentId === 'muse_a' && isUsableSecret(this.env.MUSE_A_TOKEN)) {
      return this.env.MUSE_A_TOKEN.trim();
    }
    if (agentId === 'muse_b' && isUsableSecret(this.env.MUSE_B_TOKEN)) {
      return this.env.MUSE_B_TOKEN.trim();
    }
    return null;
  }

  private getEnvFallbackFingerprint(agentId: AgentId): string | null {
    if (agentId === 'muse_a') return this.envFingerprints.muse_a;
    if (agentId === 'muse_b') return this.envFingerprints.muse_b;
    return null;
  }

  private async authenticateRequest(request: Request): Promise<AuthRole | null> {
    // 1. Edge-verified Cloudflare Access RS256 JWT (header stripped externally by src/index.ts)
    if (request.headers.get('X-WarRoom-Cf-Access') === '1') {
      return 'supervisor';
    }

    const token = request.headers.get('X-WarRoom-Internal-Token')?.trim() || '';
    if (!token) return null;

    // 2. Master Supervisor Token (Cloudflare Secret)
    if (
      isUsableSecret(this.env.SUPERVISOR_TOKEN) &&
      timingSafeEquals(token, this.env.SUPERVISOR_TOKEN.trim())
    ) {
      return 'supervisor';
    }

    // 3. Enabled participants (dynamic SHA-256 hash overrides env fallback for instant rotation/revocation)
    const tokenHash = await sha256Hex(token);
    const enabledAgents = this.getEnabledAgentRows();

    for (const ag of enabledAgents) {
      if (ag.token_hash) {
        if (timingSafeEquals(tokenHash, ag.token_hash)) {
          return ag.id;
        }
        // Custom hash overrides env fallback; old env secret is intentionally revoked
        continue;
      }
      const envFallback = this.getEnvFallbackToken(ag.id);
      if (envFallback && timingSafeEquals(token, envFallback)) {
        return ag.id;
      }
    }

    return null;
  }

  private buildViewerIdentity(role: AuthRole): ViewerIdentity {
    const meta = this.getMetaRow();
    if (role === 'supervisor') {
      return {
        id: 'supervisor',
        name: meta.supervisor_name || '監督者',
        title: meta.supervisor_title || '監督者',
        role: meta.supervisor_title || '監督者',
        color: 'supervisor',
        is_supervisor: true,
      };
    }
    const ag = this.getAgentRows()[role];
    return {
      id: role,
      name: ag?.name || role,
      title: ag?.role || '與會者',
      role: ag?.role || '與會者',
      color: ag?.color || 'teal',
      is_supervisor: false,
    };
  }

  private formatAgentPresence(row: AgentRow, now: number): AgentPresence {
    const seen = this.liveSeenAt[row.id] ?? row.last_seen_at;
    const isOnline = row.enabled === 1 && seen !== null && now - seen <= PRESENCE_OFFLINE_MS;
    const effectiveState: AgentActivityState = isOnline
      ? row.state === 'offline'
        ? 'idle'
        : row.state
      : 'offline';

    let tokenSource: 'custom' | 'env' | 'none' = 'none';
    let tokenFingerprint: string | null = null;
    if (row.token_hash) {
      tokenSource = 'custom';
      tokenFingerprint = row.token_fingerprint || fingerprintFromHash(row.token_hash);
    } else if (this.getEnvFallbackToken(row.id)) {
      tokenSource = 'env';
      tokenFingerprint = this.getEnvFallbackFingerprint(row.id);
    }

    return {
      id: row.id,
      name: row.name,
      role: row.role,
      color: normalizeAgentColor(row.color, row.sort_order),
      enabled: row.enabled === 1,
      state: effectiveState,
      last_seen_at: seen,
      cursor_msg_id: row.cursor_msg_id,
      handled_turn_seq: row.handled_turn_seq,
      token_source: tokenSource,
      token_fingerprint: tokenFingerprint,
      token_updated_at: row.token_updated_at ?? null,
      sort_order: row.sort_order,
    };
  }

  private buildTopicSummaries(): TopicSummary[] {
    const topics = this.getTopicRows();
    const msgCounts = new Map<string, number>();
    for (const r of this.sql
      .exec(`SELECT topic_id, COUNT(*) AS cnt FROM messages GROUP BY topic_id`)
      .toArray() as Array<{ topic_id: string; cnt: number }>) {
      msgCounts.set(r.topic_id, Number(r.cnt));
    }

    const taskCounts = new Map<string, { total: number; proposed: number }>();
    for (const r of this.sql
      .exec(
        `SELECT topic_id, COUNT(*) AS total, SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS proposed
         FROM tasks GROUP BY topic_id`
      )
      .toArray() as Array<{ topic_id: string; total: number; proposed: number }>) {
      taskCounts.set(r.topic_id, { total: Number(r.total), proposed: Number(r.proposed || 0) });
    }

    return topics.map((t) => {
      const tc = taskCounts.get(t.id) || { total: 0, proposed: 0 };
      return {
        id: t.id,
        title: t.title,
        phase: t.phase,
        message_count: msgCounts.get(t.id) || 0,
        task_count: tc.total,
        proposed_count: tc.proposed,
        created_at: t.created_at,
        updated_at: t.updated_at,
      };
    });
  }

  private buildRoomState(focusTopicId?: string): RoomState {
    const meta = this.getMetaRow();
    const topic = this.resolveTopicRow(focusTopicId || meta.active_topic_id);
    const agentList = this.getAgentRowList();
    const now = Date.now();

    const agents: Record<AgentId, AgentPresence> = {};
    const agentOrder: AgentId[] = [];
    for (const row of agentList) {
      agents[row.id] = this.formatAgentPresence(row, now);
      agentOrder.push(row.id);
    }

    return {
      room_id: meta.room_id,
      title: meta.title,
      topic: topic.title,
      active_topic_id: meta.active_topic_id,
      supervisor_name: meta.supervisor_name || '監督者',
      supervisor_title: meta.supervisor_title || '監督者',
      mode: meta.mode || 'discuss_and_dispatch',
      ui_theme: meta.ui_theme || 'paper',
      phase: topic.phase,
      next_speaker: topic.next_speaker,
      turn_seq: topic.turn_seq,
      single_target_mode: topic.single_target_mode === 1,
      ai_turns_used: topic.ai_turns_used,
      max_ai_turns: meta.max_ai_turns,
      exec_pings_used: topic.exec_pings_used,
      max_exec_pings: meta.max_exec_pings,
      daily_dispatches_used: meta.daily_dispatches_used,
      max_daily_dispatches: meta.max_daily_dispatches,
      lease_minutes: meta.lease_minutes,
      agent_order: agentOrder,
      agents,
      topics: this.buildTopicSummaries(),
      updated_at: Math.max(meta.updated_at, topic.updated_at),
    };
  }

  private mapMessage(row: MessageRow): ChatMessage {
    let meta: MessageReplyMeta | null = null;
    if (row.meta_json) {
      try {
        meta = JSON.parse(row.meta_json) as MessageReplyMeta;
      } catch {
        meta = null;
      }
    }
    return {
      id: row.id,
      topic_id: row.topic_id || DEFAULT_TOPIC_ID,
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

  private getMessages(limit = 100, sinceId = 0, topicId?: string): ChatMessage[] {
    const targetTopic = topicId || this.getMetaRow().active_topic_id;
    if (sinceId > 0) {
      const rows = this.sql
        .exec(
          `SELECT * FROM messages WHERE topic_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
          targetTopic,
          sinceId,
          limit
        )
        .toArray() as unknown as MessageRow[];
      return rows.map((r) => this.mapMessage(r));
    }
    const rows = this.sql
      .exec(
        `SELECT * FROM (SELECT * FROM messages WHERE topic_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC`,
        targetTopic,
        limit
      )
      .toArray() as unknown as MessageRow[];
    return rows.map((r) => this.mapMessage(r));
  }

  private getAllMessages(limit = 1000): ChatMessage[] {
    const rows = this.sql
      .exec(
        `SELECT * FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC`,
        limit
      )
      .toArray() as unknown as MessageRow[];
    return rows.map((r) => this.mapMessage(r));
  }

  private getMessageById(id: number): ChatMessage | null {
    const rows = this.sql
      .exec(`SELECT * FROM messages WHERE id = ?`, id)
      .toArray() as unknown as MessageRow[];
    return rows.length > 0 ? this.mapMessage(rows[0]) : null;
  }

  private mapTask(row: TaskRow): TaskItem {
    return {
      id: row.id,
      topic_id: row.topic_id || DEFAULT_TOPIC_ID,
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

  private getTasks(topicId?: string | 'all'): TaskItem[] {
    if (topicId === 'all') {
      const rows = this.sql
        .exec(`SELECT * FROM tasks ORDER BY seq ASC`)
        .toArray() as unknown as TaskRow[];
      return rows.map((r) => this.mapTask(r));
    }
    const targetTopic = topicId || this.getMetaRow().active_topic_id;
    const rows = this.sql
      .exec(`SELECT * FROM tasks WHERE topic_id = ? ORDER BY seq ASC`, targetTopic)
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
    return rows.map((r) => {
      let detail: Record<string, unknown> | null = null;
      if (r.detail_json) {
        try {
          detail = JSON.parse(r.detail_json) as Record<string, unknown>;
        } catch {
          detail = null;
        }
      }
      return {
        id: r.id,
        task_id: r.task_id,
        actor: r.actor,
        action: r.action,
        detail,
        created_at: r.created_at,
      };
    });
  }

  private wakeExpiryMs(): number {
    const raw = Number(this.env.WAKE_EXPIRY_MS);
    return Number.isFinite(raw) && raw >= 1000 && raw <= WAKE_EXPIRY_MS ? raw : WAKE_EXPIRY_MS;
  }

  private expireWakeRequests(now = Date.now()): void {
    this.sql.exec(
      `UPDATE wake_requests SET status = 'expired', expired_at = COALESCE(expired_at, ?), updated_at = ?
       WHERE status IN ('pending', 'hook_awake', 'read') AND requested_at <= ?`,
      now,
      now,
      now - this.wakeExpiryMs()
    );
  }

  private mapWake(row: WakeRow): WakeRequest {
    return {
      id: row.id,
      topic_id: row.topic_id,
      topic_title: this.getTopicRow(row.topic_id)?.title || row.topic_id,
      target: row.target,
      requested_by: row.requested_by,
      requested_at: row.requested_at,
      status: row.status,
      hook_awake_at: row.hook_awake_at ?? null,
      read_at: row.read_at ?? null,
      replied_at: row.replied_at ?? null,
      reply_message_id: row.reply_message_id ?? null,
      expired_at: row.expired_at ?? null,
      late_reply: Boolean(row.expired_at && row.replied_at),
      note: row.note ?? null,
      updated_at: row.updated_at,
    };
  }

  private getWakeRequests(topicId: string, limit = 20): WakeRequest[] {
    this.expireWakeRequests();
    const rows = this.sql
      .exec(
        `SELECT * FROM (SELECT * FROM wake_requests WHERE topic_id = ? ORDER BY id DESC LIMIT ?)
         ORDER BY id ASC`,
        topicId,
        limit
      )
      .toArray() as unknown as WakeRow[];
    return rows.map((r) => this.mapWake(r));
  }

  private getPendingWakesForAgent(agent: AgentId): WakeRequest[] {
    this.expireWakeRequests();
    const rows = this.sql
      .exec(
        `SELECT * FROM wake_requests
         WHERE target = ? AND status IN ('pending', 'hook_awake', 'read')
         ORDER BY requested_at ASC, id ASC`,
        agent
      )
      .toArray() as unknown as WakeRow[];
    return rows.map((r) => this.mapWake(r));
  }

  private broadcastWakeRequests(topicId: string): void {
    this.broadcast('wake_requests', {
      topic_id: topicId,
      wake_requests: this.getWakeRequests(topicId),
    });
  }

  private async handleCreateWake(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      topic_id?: string;
      target?: string;
    } | null;
    if (!body?.target) return errorResponse('Missing wake target');
    const topic = body.topic_id ? this.getTopicRow(body.topic_id) : null;
    if (!topic) return errorResponse('Topic not found', 404, 'NOT_FOUND');

    const enabled = this.getEnabledAgentRows();
    const targets =
      body.target === 'all'
        ? enabled.map((a) => a.id)
        : enabled.some((a) => a.id === body.target)
          ? [body.target]
          : [];
    if (targets.length === 0) {
      return errorResponse('Wake target is not an enabled participant', 400, 'INVALID_TARGET');
    }

    this.expireWakeRequests();
    const now = Date.now();
    const created: WakeRequest[] = [];
    let reused = false;
    for (const target of targets) {
      const existing = this.sql
        .exec(
          `SELECT * FROM wake_requests
           WHERE topic_id = ? AND target = ? AND status IN ('pending', 'hook_awake', 'read')
           ORDER BY id DESC LIMIT 1`,
          topic.id,
          target
        )
        .toArray() as unknown as WakeRow[];
      if (existing.length > 0) {
        reused = true;
        created.push(this.mapWake(existing[0]));
        continue;
      }
      this.sql.exec(
        `INSERT INTO wake_requests (topic_id, target, requested_by, requested_at, status, updated_at)
         VALUES (?, ?, 'supervisor', ?, 'pending', ?)`,
        topic.id,
        target,
        now,
        now
      );
      const row = this.sql
        .exec(`SELECT * FROM wake_requests WHERE id = last_insert_rowid()`)
        .toArray()[0] as unknown as WakeRow;
      created.push(this.mapWake(row));
      this.recordAudit('supervisor', 'wake_requested', null, {
        wake_id: row.id,
        topic_id: topic.id,
        target,
      });
    }
    this.broadcastWakeRequests(topic.id);
    return jsonResponse(
      { ok: true, wake_requests: created, reused, topic_id: topic.id },
      reused && created.length === 1 ? 200 : 201
    );
  }

  private async handleWakeAck(
    wakeId: number,
    request: Request,
    agent: AgentId
  ): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      stage?: string;
      reply_message_id?: number;
      note?: string;
    } | null;
    const stage = body?.stage;
    if (!stage || !['hook_awake', 'read', 'replied', 'blocked_by_turn'].includes(stage)) {
      return errorResponse('Invalid wake ack stage', 400, 'INVALID_STAGE');
    }
    this.expireWakeRequests();
    const rows = this.sql
      .exec(`SELECT * FROM wake_requests WHERE id = ?`, wakeId)
      .toArray() as unknown as WakeRow[];
    if (rows.length === 0) return errorResponse('Wake request not found', 404, 'NOT_FOUND');
    const row = rows[0];
    if (row.target !== agent) {
      return errorResponse('Wake request belongs to another participant', 403, 'FORBIDDEN');
    }
    if (row.status === 'replied') {
      return jsonResponse({ ok: true, wake_request: this.mapWake(row) });
    }

    const now = Date.now();
    let replyMessageId = row.reply_message_id ?? null;
    if (stage === 'replied' && typeof body?.reply_message_id === 'number') {
      const msg = this.getMessageById(Math.round(body.reply_message_id));
      if (!msg || msg.sender !== agent || msg.topic_id !== row.topic_id) {
        return errorResponse('Reply message does not belong to this wake topic/agent', 400, 'INVALID_REPLY');
      }
      replyMessageId = msg.id;
    }

    const hookAwakeAt = row.hook_awake_at ?? now;
    const readAt =
      stage === 'read' || stage === 'replied' ? row.read_at ?? now : row.read_at ?? null;
    const repliedAt = stage === 'replied' ? row.replied_at ?? now : row.replied_at ?? null;
    // Never regress: read stays read on a late hook_awake ack, etc.
    const rank: Record<WakeStatus, number> = {
      pending: 0,
      expired: 0,
      hook_awake: 1,
      read: 2,
      blocked_by_turn: 3,
      replied: 4,
    };
    const nextStatus =
      rank[stage as WakeStatus] >= rank[row.status] ? (stage as WakeStatus) : row.status;
    const note =
      typeof body?.note === 'string' && body.note.trim()
        ? body.note.trim().slice(0, 300)
        : stage === 'blocked_by_turn'
          ? row.note ?? '已醒，但被回合擋住（未提供原因）'
          : row.note ?? null;

    this.sql.exec(
      `UPDATE wake_requests
       SET status = ?, hook_awake_at = ?, read_at = ?, replied_at = ?,
           reply_message_id = ?, note = ?, updated_at = ?
       WHERE id = ?`,
      nextStatus,
      hookAwakeAt,
      readAt,
      repliedAt,
      replyMessageId,
      note,
      now,
      wakeId
    );
    const updated = this.sql
      .exec(`SELECT * FROM wake_requests WHERE id = ?`, wakeId)
      .toArray()[0] as unknown as WakeRow;
    this.broadcastWakeRequests(row.topic_id);
    return jsonResponse({ ok: true, wake_request: this.mapWake(updated) });
  }

  private autoAckWakeReplied(agent: AgentId, topicId: string, replyMessageId: number | null): void {
    this.expireWakeRequests();
    const now = Date.now();
    const active = this.sql
      .exec(
        `SELECT id FROM wake_requests
         WHERE topic_id = ? AND target = ? AND status IN ('pending', 'hook_awake', 'read', 'expired')`,
        topicId,
        agent
      )
      .toArray() as Array<{ id: number }>;
    if (active.length === 0) return;
    this.sql.exec(
      `UPDATE wake_requests
       SET status = 'replied',
           hook_awake_at = COALESCE(hook_awake_at, ?),
           read_at = COALESCE(read_at, ?),
           replied_at = COALESCE(replied_at, ?),
           reply_message_id = COALESCE(reply_message_id, ?),
           updated_at = ?
       WHERE topic_id = ? AND target = ?
         AND status IN ('pending', 'hook_awake', 'read', 'expired')`,
      now,
      now,
      now,
      replyMessageId,
      now,
      topicId,
      agent
    );
    this.broadcastWakeRequests(topicId);
  }

  private getSnapshot(role: AuthRole, limit = 120, requestedTopicId?: string): RoomSnapshot {
    const topic = this.resolveTopicRow(requestedTopicId);
    const room = this.buildRoomState(topic.id);
    const messages =
      role !== 'supervisor' && room.mode === 'dispatch_only'
        ? []
        : this.getMessages(limit, 0, topic.id);

    return {
      me: this.buildViewerIdentity(role),
      topic_id: topic.id,
      room,
      messages,
      tasks: this.getTasks(topic.id),
      wake_requests: this.getWakeRequests(topic.id),
      server_time: Date.now(),
    };
  }

  private nextTaskId(): string {
    const rows = this.sql.exec(`SELECT MAX(seq) AS max_seq FROM tasks`).toArray() as Array<{
      max_seq: number | null;
    }>;
    const next = (rows[0]?.max_seq ?? 0) + 1;
    return `T-${String(next).padStart(3, '0')}`;
  }

  private broadcast(
    type: string,
    payload: unknown,
    opts?: { supervisorOnly?: boolean }
  ): void {
    const frame = JSON.stringify({ type, payload, server_time: Date.now() });
    const enabledIds = new Set(this.getEnabledAgentIds());
    for (const ws of this.ctx.getWebSockets()) {
      const tags = this.ctx.getTags(ws);
      if (opts?.supervisorOnly) {
        if (!tags.includes('supervisor')) continue;
      } else if (!tags.includes('supervisor') && !tags.some((t) => enabledIds.has(t))) {
        // Disabled/removed members keep no read access, even if their
        // socket has not finished closing yet.
        continue;
      }
      try {
        ws.send(frame);
      } catch {
        // Ignore stale sockets
      }
    }
  }

  private closeMemberSockets(memberId: AgentId, reason: string): void {
        for (const ws of this.ctx.getWebSockets(memberId)) {
      try {
        ws.send(JSON.stringify({ type: 'force_disconnect', payload: { reason } }));
        ws.close(1000, reason);
      } catch {
        // Ignore stale sockets
      }
    }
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
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, nextExp));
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
    const affectedTopics = new Set<string>();
    for (const row of expiredRows) {
      const tid = row.topic_id || DEFAULT_TOPIC_ID;
      affectedTopics.add(tid);
      this.sql.exec(
        `UPDATE tasks SET status = 'expired', lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
        now,
        row.id
      );
      this.recordAudit('system', 'lease_expired', row.id, {
        previous_status: row.status,
        assignee: row.assignee,
        topic_id: tid,
      });
      const assigneeName = agents[row.assignee]?.name || row.assignee;
      this.postSystem(
        `⏰ 任務 ${row.id}「${row.title}」（${assigneeName}）租約已過期，已自動釋放執行權，請監督者決定重派或取消。`,
        { topic_id: tid },
        tid
      );
    }

    for (const tid of affectedTopics) {
      this.broadcast('tasks', { topic_id: tid, tasks: this.getTasks(tid) });
    }
    this.broadcast('room_state', this.buildRoomState());
    await this.scheduleNextLeaseAlarm();
  }

  private insertMessage(params: {
    topic_id: string;
    sender: SenderId;
    sender_name: string;
    kind: MessageKind;
    content: string;
    target: MessageTarget;
    client_msg_id?: string | null;
    meta?: MessageReplyMeta | null;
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
      `INSERT INTO messages (topic_id, sender, sender_name, kind, content, target, client_msg_id, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params.topic_id,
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
    const meta = this.getMetaRow();
    this.broadcast('message', message, {
      supervisorOnly: meta.mode === 'dispatch_only',
    });
    return { message, duplicate: false };
  }

  private postSystem(
    content: string,
    meta?: MessageReplyMeta,
    topicId?: string
  ): ChatMessage {
    const tid = topicId || this.getMetaRow().active_topic_id;
    return this.insertMessage({
      topic_id: tid,
      sender: 'system',
      sender_name: '戰情系統',
      kind: 'system',
      content,
      target: 'all',
      meta: meta ?? null,
    }).message;
  }

  private updateTopicState(
    topicId: string,
    fields: Partial<{
      title: string;
      phase: RoomPhase;
      next_speaker: AgentId | null;
      turn_seq: number;
      single_target_mode: number;
      ai_turns_used: number;
      exec_pings_used: number;
      consecutive_passes: number;
    }>
  ): void {
    const current = this.resolveTopicRow(topicId);
    const now = Date.now();
    this.sql.exec(
      `UPDATE topics SET
        title = ?,
        phase = ?,
        next_speaker = ?,
        turn_seq = ?,
        single_target_mode = ?,
        ai_turns_used = ?,
        exec_pings_used = ?,
        consecutive_passes = ?,
        updated_at = ?
       WHERE id = ?`,
      fields.title ?? current.title,
      fields.phase ?? current.phase,
      fields.next_speaker !== undefined ? fields.next_speaker : current.next_speaker,
      fields.turn_seq ?? current.turn_seq,
      fields.single_target_mode ?? current.single_target_mode,
      fields.ai_turns_used ?? current.ai_turns_used,
      fields.exec_pings_used ?? current.exec_pings_used,
      fields.consecutive_passes ?? current.consecutive_passes,
      now,
      current.id
    );

    const meta = this.getMetaRow();
    if (meta.active_topic_id === current.id) {
      this.sql.exec(
        `UPDATE room_meta SET
          topic = ?,
          phase = ?,
          next_speaker = ?,
          turn_seq = ?,
          single_target_mode = ?,
          ai_turns_used = ?,
          exec_pings_used = ?,
          consecutive_passes = ?,
          updated_at = ?
         WHERE id = 1`,
        fields.title ?? current.title,
        fields.phase ?? current.phase,
        fields.next_speaker !== undefined ? fields.next_speaker : current.next_speaker,
        fields.turn_seq ?? current.turn_seq,
        fields.single_target_mode ?? current.single_target_mode,
        fields.ai_turns_used ?? current.ai_turns_used,
        fields.exec_pings_used ?? current.exec_pings_used,
        fields.consecutive_passes ?? current.consecutive_passes,
        now
      );
    }

    this.broadcast('room_state', this.buildRoomState());
  }

  private updateRoomMeta(
    fields: Partial<{
      room_id: string;
      title: string;
      active_topic_id: string;
      supervisor_name: string;
      supervisor_title: string;
      mode: RoomMode;
      ui_theme: UiTheme;
      max_ai_turns: number;
      max_exec_pings: number;
      daily_dispatches_used: number;
      max_daily_dispatches: number;
      lease_minutes: number;
    }>
  ): void {
    const current = this.getMetaRow();
    const now = Date.now();
    this.sql.exec(
      `UPDATE room_meta SET
        room_id = ?,
        title = ?,
        active_topic_id = ?,
        supervisor_name = ?,
        supervisor_title = ?,
        mode = ?,
        ui_theme = ?,
        max_ai_turns = ?,
        max_exec_pings = ?,
        daily_dispatches_used = ?,
        max_daily_dispatches = ?,
        lease_minutes = ?,
        updated_at = ?
       WHERE id = 1`,
      fields.room_id ?? current.room_id,
      fields.title ?? current.title,
      fields.active_topic_id ?? current.active_topic_id,
      fields.supervisor_name ?? current.supervisor_name,
      fields.supervisor_title ?? current.supervisor_title,
      fields.mode ?? current.mode,
      fields.ui_theme ?? current.ui_theme ?? 'paper',
      fields.max_ai_turns ?? current.max_ai_turns,
      fields.max_exec_pings ?? current.max_exec_pings,
      fields.daily_dispatches_used ?? current.daily_dispatches_used,
      fields.max_daily_dispatches ?? current.max_daily_dispatches,
      fields.lease_minutes ?? current.lease_minutes,
      now
    );

    if (fields.active_topic_id) {
      const t = this.resolveTopicRow(fields.active_topic_id);
      this.sql.exec(
        `UPDATE room_meta SET topic = ?, phase = ?, next_speaker = ?, turn_seq = ?, single_target_mode = ?, ai_turns_used = ?, exec_pings_used = ?, consecutive_passes = ? WHERE id = 1`,
        t.title,
        t.phase,
        t.next_speaker,
        t.turn_seq,
        t.single_target_mode,
        t.ai_turns_used,
        t.exec_pings_used,
        t.consecutive_passes
      );
    }

    this.broadcast('room_state', this.buildRoomState());
  }

  private touchAgentPresence(
    agent: AgentId,
    opts?: { state?: AgentActivityState; cursorMsgId?: number; forcePersist?: boolean }
  ): void {
    const row = this.getAgentRows()[agent];
    if (!row) return;

    const now = Date.now();
    const prevSeen = this.liveSeenAt[agent] ?? row.last_seen_at ?? 0;
    const wasOffline = now - prevSeen > PRESENCE_OFFLINE_MS;
    const nextState: AgentActivityState =
      opts?.state ?? (row.state === 'offline' ? 'idle' : row.state);
    const nextCursor =
      opts?.cursorMsgId !== undefined
        ? Math.max(row.cursor_msg_id, opts.cursorMsgId)
        : row.cursor_msg_id;

    this.liveSeenAt[agent] = now;

    const lastPersisted = this.lastPersistedSeenAt[agent] ?? row.last_seen_at ?? 0;
    const stateChanged = nextState !== row.state;
    const cursorAdvanced = nextCursor > row.cursor_msg_id;
    const shouldPersist =
      opts?.forcePersist ||
      wasOffline ||
      stateChanged ||
      cursorAdvanced ||
      now - lastPersisted >= PRESENCE_FLUSH_MS;

    if (shouldPersist) {
      this.lastPersistedSeenAt[agent] = now;
      this.sql.exec(
        `UPDATE agents SET state = ?, last_seen_at = ?, cursor_msg_id = ? WHERE id = ?`,
        nextState,
        now,
        nextCursor,
        agent
      );
      if (wasOffline || stateChanged) {
        this.broadcast('room_state', this.buildRoomState());
      }
    }
  }

  private checkAgentRateLimit(agent: AgentId): boolean {
    const now = Date.now();
    const list = (this.agentRateWindow[agent] || []).filter(
      (ts) => now - ts < AGENT_MSG_RATE_WINDOW_MS
    );
    if (list.length >= AGENT_MSG_RATE_LIMIT) {
      this.agentRateWindow[agent] = list;
      return false;
    }
    list.push(now);
    this.agentRateWindow[agent] = list;
    return true;
  }

  private evaluateWakeForTopic(
    agent: AgentId,
    topic: TopicRow,
    unreadMessages: ChatMessage[],
    tasks: TaskItem[]
  ): {
    should_wake: boolean;
    wake_reason: string | null;
    wake_key: string | null;
    suggested_poll_ms: number;
    wake_msg_id: number;
  } {
    const meta = this.getMetaRow();
    const agentRow = this.getAgentRows()[agent];
    if (!agentRow || agentRow.enabled !== 1) {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
    }
    const now = Date.now();

    if (topic.phase === 'PAUSED') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
    }

    const relevantSupervisorMsgs = unreadMessages.filter(
      (m) => m.sender === 'supervisor' && (m.target === agent || m.target === 'all')
    );
    if (relevantSupervisorMsgs.length > 0 && meta.mode !== 'dispatch_only') {
      const latestId = relevantSupervisorMsgs[relevantSupervisorMsgs.length - 1].id;
      return {
        should_wake: true,
        wake_reason: 'supervisor_command',
        wake_key: `sup_msg:${topic.id}:${latestId}`,
        suggested_poll_ms: 3_000,
        wake_msg_id: latestId,
      };
    }

    if (meta.mode !== 'dispatch_only') {
      const peerMsgs = unreadMessages.filter(
        (m) =>
          m.sender !== 'supervisor' &&
          m.sender !== 'system' &&
          m.sender !== agent &&
          (m.target === agent || m.target === 'all') &&
          m.kind !== 'pass'
      );
      if (
        peerMsgs.length > 0 &&
        (topic.phase !== 'EXECUTING' || topic.exec_pings_used < meta.max_exec_pings)
      ) {
        const latestId = peerMsgs[peerMsgs.length - 1].id;
        return {
          should_wake: true,
          wake_reason: 'peer_message',
          wake_key: `peer_msg:${topic.id}:${latestId}`,
          suggested_poll_ms: 3_000,
          wake_msg_id: latestId,
        };
      }
    }

    if (topic.phase === 'AWAITING_CONFIRM') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 15_000, wake_msg_id: 0 };
    }

    if (topic.phase === 'IDLE') {
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
    }

    if (topic.phase === 'DISCUSSING') {
      if (meta.mode === 'dispatch_only') {
        return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 30_000, wake_msg_id: 0 };
      }
      if (topic.next_speaker === agent && agentRow.handled_turn_seq < topic.turn_seq) {
        return {
          should_wake: true,
          wake_reason: 'your_turn_to_discuss',
          wake_key: `discuss:${topic.id}:${topic.turn_seq}`,
          suggested_poll_ms: 2_000,
          wake_msg_id: 0,
        };
      }
      return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: 2_500, wake_msg_id: 0 };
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
        wake_key: `assigned:${topic.id}:${assignedTasks.map((t) => `${t.id}:${t.scope_hash.slice(0, 8)}`).join(',')}`,
        suggested_poll_ms: 3_000,
        wake_msg_id: 0,
      };
    }

    const reviewTasks = tasks.filter(
      (t) => t.reviewer === agent && t.status === 'review' && t.confirmed_by_supervisor
    );
    if (reviewTasks.length > 0) {
      return {
        should_wake: true,
        wake_reason: 'peer_review_requested',
        wake_key: `review:${topic.id}:${reviewTasks.map((t) => `${t.id}:${t.updated_at}`).join(',')}`,
        suggested_poll_ms: 3_000,
        wake_msg_id: 0,
      };
    }

    const quietExecMs = now - topic.updated_at > 60_000 ? 12_000 : 3_500;
    return { should_wake: false, wake_reason: null, wake_key: null, suggested_poll_ms: quietExecMs, wake_msg_id: 0 };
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
    const role = rows[0].role;
    if (role !== 'supervisor') {
      const ag = this.getAgentRows()[role];
      if (!ag || ag.enabled !== 1) return null;
    }
    return role;
  }

  private handleWebSocketUpgrade(request: Request, role: AuthRole, requestedTopic?: string): Response {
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
        payload: this.getSnapshot(role, 120, requestedTopic),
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
      topic_id?: string;
      reply_to_id?: number;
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

    const topicRow = this.resolveTopicRow(body.topic_id);
    const meta = this.getMetaRow();

    // When Supervisor posts in a specific topic tab, automatically make it the active focus topic
    if (role === 'supervisor' && topicRow.id !== meta.active_topic_id) {
      this.updateRoomMeta({ active_topic_id: topicRow.id });
    }

    if (role === 'supervisor' && content.startsWith('/')) {
      const cmdRes = await this.handleSupervisorSlashCommand(content, topicRow.id);
      if (cmdRes) return cmdRes;
    }

    const enabledAgents = this.getEnabledAgentRows();
    const agentsMap = this.getAgentRows();
    const target = detectMentionTarget(
      content,
      enabledAgents.map((a) => ({ id: a.id, name: a.name })),
      meta.supervisor_name || '監督者',
      body.target
    );
    const senderName =
      role === 'supervisor'
        ? meta.supervisor_name || '監督者'
        : agentsMap[role]?.name || role;

    if (role !== 'supervisor' && topicRow.phase === 'PAUSED') {
      return errorResponse('Room is paused by supervisor', 409, 'ROOM_PAUSED');
    }

    if (role !== 'supervisor' && kind === 'pass') {
      this.touchAgentPresence(role, { state: 'idle', forcePersist: true });
      this.sql.exec(`UPDATE agents SET handled_turn_seq = ? WHERE id = ?`, topicRow.turn_seq, role);

      if (topicRow.phase === 'DISCUSSING' && topicRow.next_speaker === role) {
        const nextPasses = topicRow.consecutive_passes + 1;
        const enabledIds = this.getEnabledAgentIds();
        const hasProposedTasks = this.getTasks(topicRow.id).some((t) => t.status === 'proposed');

        if (
          nextPasses >= Math.max(1, enabledIds.length) ||
          topicRow.ai_turns_used >= Math.max(2, enabledIds.length) ||
          hasProposedTasks ||
          topicRow.single_target_mode === 1
        ) {
          this.updateTopicState(topicRow.id, {
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            consecutive_passes: 0,
          });
          this.postSystem(
            `${senderName} 表示無補充，討論收斂，等待監督者確認或指示。`,
            undefined,
            topicRow.id
          );
        } else {
          const next = nextParticipant(role, enabledIds);
          this.updateTopicState(topicRow.id, {
            next_speaker: next,
            turn_seq: topicRow.turn_seq + 1,
            consecutive_passes: nextPasses,
          });
        }
      }

      this.autoAckWakeReplied(role, topicRow.id, null);
      return jsonResponse({ ok: true, passed: true, room: this.buildRoomState(topicRow.id) });
    }

    // Build optional quote/reply metadata
    let msgMeta: MessageReplyMeta | null = null;
    if (body.ready_for_confirm) {
      msgMeta = { ...(msgMeta || {}), ready_for_confirm: true };
    }
    if (typeof body.reply_to_id === 'number' && Number.isFinite(body.reply_to_id)) {
      const quoted = this.getMessageById(Math.round(body.reply_to_id));
      if (quoted && quoted.topic_id === topicRow.id) {
        const excerpt =
          quoted.content.length > 140 ? `${quoted.content.slice(0, 140)}…` : quoted.content;
        msgMeta = {
          ...(msgMeta || {}),
          reply_to_id: quoted.id,
          reply_to_sender: quoted.sender_name,
          reply_to_sender_id: quoted.sender,
          reply_to_excerpt: excerpt,
        };
      }
    }

    const { message, duplicate } = this.insertMessage({
      topic_id: topicRow.id,
      sender: role,
      sender_name: senderName,
      kind,
      content,
      target,
      client_msg_id: body.client_msg_id ?? null,
      meta: msgMeta,
    });

    if (duplicate) {
      return jsonResponse({
        ok: true,
        duplicate: true,
        message,
        room: this.buildRoomState(topicRow.id),
      });
    }

    if (role !== 'supervisor') {
      this.autoAckWakeReplied(role, topicRow.id, message.id);
    }

    const enabledIds = this.getEnabledAgentIds();
    const createdTasks: TaskItem[] = [];
    if (Array.isArray(body.proposed_tasks) && body.proposed_tasks.length > 0) {
      for (const raw of body.proposed_tasks.slice(0, 10)) {
        if (!raw.title || !raw.assignee || !agentsMap[raw.assignee]) continue;
        const defaultReviewer = nextParticipant(raw.assignee, enabledIds) || 'supervisor';
        const created = await this.createTaskRecord({
          topic_id: topicRow.id,
          title: raw.title.trim(),
          description: (raw.description || '').trim(),
          forbidden: (raw.forbidden || '').trim(),
          assignee: raw.assignee,
          reviewer: raw.reviewer !== undefined ? raw.reviewer : defaultReviewer,
          proposed_by: role,
          deliverable: (raw.deliverable || '').trim(),
          confirmed: false,
        });
        createdTasks.push(created);
      }
    }

    if (role === 'supervisor') {
      if (meta.mode === 'dispatch_only' || topicRow.phase === 'EXECUTING') {
        // Do not alter execution or dispatch_only phase on chat messages
      } else if (enabledIds.length > 0) {
        const isSpecificAgent = target !== 'all' && target !== 'supervisor' && enabledIds.includes(target);
        const firstSpeaker: AgentId = isSpecificAgent ? target : enabledIds[0];
        const singleMode = isSpecificAgent ? 1 : 0;
        const resetTurns =
          topicRow.phase === 'IDLE' ||
          topicRow.phase === 'AWAITING_CONFIRM' ||
          topicRow.phase === 'PAUSED';

        this.updateTopicState(topicRow.id, {
          phase: 'DISCUSSING',
          next_speaker: firstSpeaker,
          turn_seq: topicRow.turn_seq + 1,
          single_target_mode: singleMode,
          ai_turns_used: resetTurns ? 0 : topicRow.ai_turns_used,
          consecutive_passes: 0,
        });
      }
    } else {
      this.touchAgentPresence(role, {
        state: topicRow.phase === 'EXECUTING' ? 'working' : 'idle',
        cursorMsgId: message.id,
        forcePersist: true,
      });
      this.sql.exec(`UPDATE agents SET handled_turn_seq = ? WHERE id = ?`, topicRow.turn_seq, role);

      if (topicRow.phase === 'DISCUSSING' && meta.mode !== 'dispatch_only') {
        const nextTurns = topicRow.ai_turns_used + 1;
        const explicitPeerTarget =
          target !== 'all' && target !== 'supervisor' && target !== role && enabledIds.includes(target)
            ? target
            : null;
        const nextPeer = explicitPeerTarget || nextParticipant(role, enabledIds);
        const wantsConfirm = Boolean(body.ready_for_confirm);

        const effectiveMaxTurns =
          meta.mode === 'standup_sync'
            ? Math.max(1, enabledIds.length)
            : meta.mode === 'brainstorm'
              ? Math.min(30, meta.max_ai_turns + 4)
              : meta.max_ai_turns;

        if (nextTurns >= effectiveMaxTurns) {
          this.updateTopicState(topicRow.id, {
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
          const limitNotice =
            meta.mode === 'standup_sync'
              ? `📋 輪流簡報同步完成（共 ${nextTurns} 位與會者回報），等待監督者檢視或下達下一步。`
              : `已達本輪討論上限（${nextTurns}/${effectiveMaxTurns}），自動暫停等待監督者拍板或點擊「繼續討論」。`;
          this.postSystem(limitNotice, undefined, topicRow.id);
        } else if (wantsConfirm && (nextTurns >= 2 || topicRow.single_target_mode === 1)) {
          this.updateTopicState(topicRow.id, {
            phase: 'AWAITING_CONFIRM',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
          this.postSystem(
            `${senderName} 已提交分工草案，等待監督者確認開工。`,
            undefined,
            topicRow.id
          );
        } else if (topicRow.single_target_mode === 1 && !explicitPeerTarget) {
          const hasDraft = this.getTasks(topicRow.id).some((t) => t.status === 'proposed');
          this.updateTopicState(topicRow.id, {
            phase: hasDraft ? 'AWAITING_CONFIRM' : 'IDLE',
            next_speaker: null,
            ai_turns_used: nextTurns,
            consecutive_passes: 0,
          });
        } else {
          this.updateTopicState(topicRow.id, {
            next_speaker: nextPeer,
            turn_seq: topicRow.turn_seq + 1,
            ai_turns_used: nextTurns,
            single_target_mode: 0,
            consecutive_passes: 0,
          });
        }
      } else if (topicRow.phase === 'EXECUTING' && meta.mode !== 'dispatch_only') {
        if (target !== 'all' && target !== 'supervisor' && target !== role && enabledIds.includes(target)) {
          const nextPings = topicRow.exec_pings_used + 1;
          this.updateTopicState(topicRow.id, { exec_pings_used: nextPings });
          if (nextPings >= meta.max_exec_pings) {
            this.postSystem(
              `執行期間成員互相提問已達上限（${nextPings}/${meta.max_exec_pings}），後續需由監督者協調。`,
              undefined,
              topicRow.id
            );
          }
        }
      }
    }

    return jsonResponse({
      ok: true,
      message,
      created_tasks: createdTasks,
      room: this.buildRoomState(topicRow.id),
    });
  }

  private handleDeleteMessage(msgId: number, role: AuthRole): Response {
    if (role !== 'supervisor') {
      return errorResponse('Only supervisor can delete messages', 403, 'FORBIDDEN');
    }
    const existing = this.getMessageById(msgId);
    if (!existing) {
      return errorResponse(`Message #${msgId} not found`, 404, 'NOT_FOUND');
    }
    this.sql.exec(`DELETE FROM messages WHERE id = ?`, msgId);
    this.recordAudit('supervisor', 'message_deleted', null, {
      message_id: msgId,
      topic_id: existing.topic_id,
      sender: existing.sender,
    });
    this.broadcast('message_deleted', { id: msgId, topic_id: existing.topic_id });
    this.broadcast('room_state', this.buildRoomState());
    return jsonResponse({ ok: true, deleted_id: msgId, topic_id: existing.topic_id });
  }

  private async handleSupervisorSlashCommand(
    content: string,
    topicId: string
  ): Promise<Response | null> {
    const parts = content.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    if (cmd === '/stop' || cmd === '/pause') return this.handlePause(topicId);
    if (cmd === '/resume') {
      const targetArg = parts[1]?.toLowerCase();
      const enabledIds = this.getEnabledAgentIds();
      const speaker: AgentId =
        targetArg && enabledIds.includes(targetArg)
          ? targetArg
          : targetArg === 'b' && enabledIds.includes('muse_b')
            ? 'muse_b'
            : enabledIds[0] || 'muse_a';
      return this.handleResume(speaker, topicId);
    }
    if (cmd === '/go' || cmd === '/confirm') return this.handleConfirmTasks(topicId);
    if (cmd === '/more') return this.handleExtendTurns(clampInt(parts[1] ?? 4, 1, 12, 4), topicId);
    return null;
  }

  private async createTaskRecord(input: {
    topic_id: string;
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
        id, topic_id, title, description, forbidden, assignee, reviewer, status, proposed_by,
        confirmed_by_supervisor, scope_hash, confirmed_scope_hash, lease_expires_at,
        deliverable, progress_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      id,
      input.topic_id,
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
      topic_id: input.topic_id,
      assignee: input.assignee,
      scope_hash: scopeHash,
    });
    if (input.confirmed) {
      await this.scheduleNextLeaseAlarm();
    }
    this.broadcast('tasks', { topic_id: input.topic_id, tasks: this.getTasks(input.topic_id) });
    this.broadcast('room_state', this.buildRoomState());
    return task;
  }

  private async handleCreateTask(request: Request, role: AuthRole): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      topic_id?: string;
      title?: string;
      description?: string;
      forbidden?: string;
      assignee?: AgentId;
      reviewer?: AgentId | 'supervisor' | null;
      deliverable?: string;
      confirm_immediately?: boolean;
    } | null;

    if (!body || !body.title?.trim()) return errorResponse('Task title is required');
    const agents = this.getAgentRows();
    if (!body.assignee || !agents[body.assignee]) {
      return errorResponse('Task assignee must be a valid room participant');
    }

    const topicRow = this.resolveTopicRow(body.topic_id);
    const confirmNow = role === 'supervisor' && Boolean(body.confirm_immediately);
    const meta = this.getMetaRow();
    if (confirmNow && meta.daily_dispatches_used + 1 > meta.max_daily_dispatches) {
      return errorResponse(
        `已達每日派單上限（${meta.daily_dispatches_used}/${meta.max_daily_dispatches}），請於設定調整上限後再派單。`,
        429,
        'DAILY_DISPATCH_LIMIT'
      );
    }

    const enabledIds = this.getEnabledAgentIds();
    const defaultReviewer = nextParticipant(body.assignee, enabledIds) || 'supervisor';

    const task = await this.createTaskRecord({
      topic_id: topicRow.id,
      title: body.title.trim(),
      description: (body.description || '').trim(),
      forbidden: (body.forbidden || '').trim(),
      assignee: body.assignee,
      reviewer: body.reviewer !== undefined ? body.reviewer : defaultReviewer,
      proposed_by: role,
      deliverable: (body.deliverable || '').trim(),
      confirmed: confirmNow,
    });

    if (confirmNow) {
      this.updateRoomMeta({ daily_dispatches_used: meta.daily_dispatches_used + 1 });
      this.updateTopicState(topicRow.id, { phase: 'EXECUTING', next_speaker: null });
      this.postSystem(
        `${meta.supervisor_name || '監督者'}直接指派任務 ${task.id}「${task.title}」給 ${agents[task.assignee].name}（scope #${task.scope_hash.slice(0, 8)}），開始執行。`,
        undefined,
        topicRow.id
      );
    }

    return jsonResponse(
      { ok: true, task, tasks: this.getTasks(topicRow.id), room: this.buildRoomState(topicRow.id) },
      201
    );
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

    const agents = this.getAgentRows();
    const nextTitle = body.title !== undefined ? body.title.trim() || existing.title : existing.title;
    const nextDesc = body.description !== undefined ? body.description.trim() : existing.description;
    const nextForbidden = body.forbidden !== undefined ? body.forbidden.trim() : existing.forbidden;
    const nextAssignee: AgentId =
      body.assignee && agents[body.assignee] ? body.assignee : existing.assignee;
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
    const topicRow = this.resolveTopicRow(existing.topic_id);

    let nextConfirmed = existing.confirmed_by_supervisor ? 1 : 0;
    let nextConfirmedScopeHash = existing.confirmed_scope_hash;
    let nextLeaseExpiresAt = existing.lease_expires_at;
    let scopeInvalidated = false;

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
    const topicTasks = this.getTasks(topicRow.id);
    this.broadcast('tasks', { topic_id: topicRow.id, tasks: topicTasks });
    await this.scheduleNextLeaseAlarm();

    if (scopeInvalidated) {
      this.recordAudit('supervisor', 'scope_changed_confirmation_invalidated', taskId, {
        old_scope_hash: existing.scope_hash,
        new_scope_hash: nextScopeHash,
      });
      this.updateTopicState(topicRow.id, { phase: 'AWAITING_CONFIRM', next_speaker: null });
      this.postSystem(
        `⚠️ 任務 ${taskId} 範圍內容已變更（scope #${existing.scope_hash.slice(0, 8)} → #${nextScopeHash.slice(0, 8)}），原確認自動失效並退回草案，請重新確認後再派單。`,
        undefined,
        topicRow.id
      );
      return jsonResponse({
        ok: true,
        scope_invalidated: true,
        task: updated,
        tasks: topicTasks,
        room: this.buildRoomState(topicRow.id),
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
      const hasActive = this.getTasks('all').some(
        (t) => t.assignee === role && (t.status === 'assigned' || t.status === 'in_progress')
      );
      this.touchAgentPresence(role, { state: hasActive ? 'working' : 'idle', forcePersist: true });
    }

    if (nextStatus !== existing.status) {
      const assigneeName = agents[updated.assignee]?.name || updated.assignee;
      if (nextStatus === 'blocked') {
        this.postSystem(
          `⚠️ 任務 ${updated.id}「${updated.title}」回報卡關（${assigneeName}）：${updated.progress_note || '未附說明'}`,
          undefined,
          topicRow.id
        );
      } else if (nextStatus === 'review' && updated.reviewer && updated.reviewer !== 'supervisor') {
        const reviewerName = agents[updated.reviewer]?.name || updated.reviewer;
        this.postSystem(
          `任務 ${updated.id}「${updated.title}」已送交 ${reviewerName} 交叉複核。`,
          undefined,
          topicRow.id
        );
      } else if (nextStatus === 'done') {
        const confirmedTasks = topicTasks.filter((t) => t.confirmed_by_supervisor);
        const allDone =
          confirmedTasks.length > 0 && confirmedTasks.every((t) => t.status === 'done');
        if (allDone && topicRow.phase === 'EXECUTING') {
          this.updateTopicState(topicRow.id, { phase: 'IDLE', next_speaker: null });
          this.postSystem(
            `✅ 所有已確認分工（共 ${confirmedTasks.length} 項）均已完成，請監督者驗收！`,
            undefined,
            topicRow.id
          );
        }
      }
    }

    return jsonResponse({
      ok: true,
      task: updated,
      tasks: topicTasks,
      room: this.buildRoomState(topicRow.id),
    });
  }

  private handleDeleteTask(taskId: string, role: AuthRole): Response {
    if (role !== 'supervisor') return errorResponse('Only supervisor can delete tasks', 403, 'FORBIDDEN');
    const existing = this.getTaskById(taskId);
    if (!existing) return errorResponse(`Task ${taskId} not found`, 404, 'NOT_FOUND');

    this.sql.exec(`DELETE FROM tasks WHERE id = ?`, taskId);
    this.recordAudit('supervisor', 'task_deleted', taskId, {
      title: existing.title,
      topic_id: existing.topic_id,
    });
    const tasks = this.getTasks(existing.topic_id);
    this.broadcast('tasks', { topic_id: existing.topic_id, tasks });
    this.broadcast('room_state', this.buildRoomState());
    return jsonResponse({ ok: true, deleted: taskId, tasks });
  }

  private async handleConfirmTasks(requestedTopicId?: string): Promise<Response> {
    const topicRow = this.resolveTopicRow(requestedTopicId);
    const tasks = this.getTasks(topicRow.id);
    const proposed = tasks.filter((t) => t.status === 'proposed');
    if (proposed.length === 0) {
      return errorResponse(
        '目前沒有待確認的分工草案，請先新增或請與會者提出草案。',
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
        topic_id: topicRow.id,
        assignee: t.assignee,
        scope_hash: hash,
        lease_expires_at: leaseExpiresAt,
      });
    }

    const updatedTasks = this.getTasks(topicRow.id);
    const agents = this.getAgentRows();
    const perAssignee = new Map<string, number>();
    for (const t of proposed) {
      const label = agents[t.assignee]?.name || t.assignee;
      perAssignee.set(label, (perAssignee.get(label) || 0) + 1);
    }
    const summaryText = Array.from(perAssignee.entries())
      .map(([name, count]) => `${name}: ${count} 項`)
      .join('、');

    this.updateRoomMeta({
      active_topic_id: topicRow.id,
      daily_dispatches_used: meta.daily_dispatches_used + proposed.length,
    });
    this.updateTopicState(topicRow.id, {
      phase: 'EXECUTING',
      next_speaker: null,
      exec_pings_used: 0,
      consecutive_passes: 0,
    });

    await this.scheduleNextLeaseAlarm();
    this.broadcast('tasks', { topic_id: topicRow.id, tasks: updatedTasks });
    this.postSystem(
      `✅ ${meta.supervisor_name || '監督者'}已確認並鎖定 ${proposed.length} 項分工範圍（${summaryText}，租約 ${meta.lease_minutes} 分鐘），正式進入平行執行！`,
      { confirmed_ids: proposed.map((t) => t.id) },
      topicRow.id
    );

    return jsonResponse({
      ok: true,
      confirmed_count: proposed.length,
      tasks: updatedTasks,
      room: this.buildRoomState(topicRow.id),
    });
  }

  private handlePause(requestedTopicId?: string): Response {
    const topicRow = this.resolveTopicRow(requestedTopicId);
    this.updateTopicState(topicRow.id, { phase: 'PAUSED', next_speaker: null });
    this.recordAudit('supervisor', 'room_paused', null, { topic_id: topicRow.id });
    this.postSystem(
      '🛑 監督者已暫停本議題運作，所有與會代理均進入靜止待命。',
      undefined,
      topicRow.id
    );
    return jsonResponse({ ok: true, room: this.buildRoomState(topicRow.id) });
  }

  private handleResume(speaker?: AgentId, requestedTopicId?: string): Response {
    const meta = this.getMetaRow();
    const topicRow = this.resolveTopicRow(requestedTopicId);
    const enabledIds = this.getEnabledAgentIds();
    const nextSpeaker = speaker && enabledIds.includes(speaker) ? speaker : enabledIds[0] || null;
    const hasConfirmedActive = this.getTasks(topicRow.id).some(
      (t) =>
        t.confirmed_by_supervisor && ['assigned', 'in_progress', 'review'].includes(t.status)
    );

    if (hasConfirmedActive) {
      this.updateTopicState(topicRow.id, { phase: 'EXECUTING', next_speaker: null });
      this.recordAudit('supervisor', 'room_resumed', null, {
        topic_id: topicRow.id,
        phase: 'EXECUTING',
      });
      this.postSystem('▶ 監督者已恢復運作，回到「平行執行」階段。', undefined, topicRow.id);
    } else if (meta.mode === 'dispatch_only' || !nextSpeaker) {
      this.updateTopicState(topicRow.id, { phase: 'IDLE', next_speaker: null });
      this.recordAudit('supervisor', 'room_resumed', null, { topic_id: topicRow.id, phase: 'IDLE' });
      this.postSystem('▶ 監督者已恢復戰情室（待機中）。', undefined, topicRow.id);
    } else {
      const nextMax =
        topicRow.ai_turns_used >= meta.max_ai_turns ? meta.max_ai_turns + 4 : meta.max_ai_turns;
      if (nextMax !== meta.max_ai_turns) {
        this.updateRoomMeta({ max_ai_turns: nextMax });
      }
      this.updateTopicState(topicRow.id, {
        phase: 'DISCUSSING',
        next_speaker: nextSpeaker,
        turn_seq: topicRow.turn_seq + 1,
        consecutive_passes: 0,
      });
      const agents = this.getAgentRows();
      this.recordAudit('supervisor', 'room_resumed', null, {
        topic_id: topicRow.id,
        phase: 'DISCUSSING',
        speaker: nextSpeaker,
      });
      this.postSystem(
        `▶ 監督者已恢復討論，由 ${agents[nextSpeaker]?.name || nextSpeaker} 接續發言。`,
        undefined,
        topicRow.id
      );
    }
    return jsonResponse({ ok: true, room: this.buildRoomState(topicRow.id) });
  }

  private handleExtendTurns(extra: number, requestedTopicId?: string): Response {
    const meta = this.getMetaRow();
    const topicRow = this.resolveTopicRow(requestedTopicId);
    if (meta.mode === 'dispatch_only') {
      return errorResponse('目前為純派單模式，請先切換回「討論＋派單」模式。', 400);
    }
    const enabledIds = this.getEnabledAgentIds();
    const nextMax = Math.min(30, meta.max_ai_turns + extra);
    const nextSpeaker: AgentId | null = topicRow.next_speaker || enabledIds[0] || null;
    this.updateRoomMeta({ max_ai_turns: nextMax });
    this.updateTopicState(topicRow.id, {
      phase: 'DISCUSSING',
      next_speaker: nextSpeaker,
      turn_seq: topicRow.turn_seq + 1,
      consecutive_passes: 0,
    });
    this.postSystem(
      `➕ 監督者增加 ${extra} 輪討論額度（上限調整為 ${nextMax} 輪），繼續討論。`,
      undefined,
      topicRow.id
    );
    return jsonResponse({ ok: true, room: this.buildRoomState(topicRow.id) });
  }

  private async handleCreateTopic(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as {
      title?: string;
      topic?: string;
    };
    const rawTitle = (body.title ?? body.topic ?? '').trim();
    const existingCount = this.getTopicRows().length;
    const title = rawTitle || `議題 ${existingCount + 1}`;
    const bytes = new Uint8Array(5);
    crypto.getRandomValues(bytes);
    const topicId = `topic-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO topics (
        id, title, phase, next_speaker, turn_seq, single_target_mode,
        ai_turns_used, exec_pings_used, consecutive_passes, created_at, updated_at
      ) VALUES (?, ?, 'IDLE', NULL, 0, 0, 0, 0, 0, ?, ?)`,
      topicId,
      title,
      now,
      now
    );

    this.updateRoomMeta({ active_topic_id: topicId });
    this.recordAudit('supervisor', 'topic_created', null, { topic_id: topicId, title });
    this.postSystem(`🧭 已建立獨立議題分頁：「${title}」`, undefined, topicId);

    const room = this.buildRoomState(topicId);
    this.broadcast('topic_created', { topic_id: topicId, title });
    return jsonResponse(
      {
        ok: true,
        topic_id: topicId,
        topic: room.topics.find((t) => t.id === topicId) || null,
        room,
        messages: this.getMessages(120, 0, topicId),
        tasks: this.getTasks(topicId),
      },
      201
    );
  }

  private async handleUpdateTopic(topicId: string, request: Request): Promise<Response> {
    const existing = this.getTopicRow(topicId);
    if (!existing) return errorResponse(`Topic ${topicId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => null)) as {
      title?: string;
      activate?: boolean;
    } | null;
    if (!body) return errorResponse('Invalid JSON');

    if (body.title !== undefined && body.title.trim()) {
      this.updateTopicState(topicId, { title: body.title.trim() });
    }
    if (body.activate) {
      this.updateRoomMeta({ active_topic_id: topicId });
    }
    return jsonResponse({ ok: true, topic_id: topicId, room: this.buildRoomState(topicId) });
  }

  private handleDeleteTopic(topicId: string): Response {
    const existing = this.getTopicRow(topicId);
    if (!existing) return errorResponse(`Topic ${topicId} not found`, 404, 'NOT_FOUND');

    const all = this.getTopicRows();
    if (all.length <= 1) {
      return errorResponse('至少需保留一個議題分頁，請先開啟新議題再刪除此頁。', 400, 'LAST_TOPIC');
    }

    this.sql.exec(`DELETE FROM messages WHERE topic_id = ?`, topicId);
    this.sql.exec(`DELETE FROM tasks WHERE topic_id = ?`, topicId);
    this.sql.exec(`DELETE FROM topics WHERE id = ?`, topicId);

    const remaining = this.getTopicRows();
    const meta = this.getMetaRow();
    const nextActiveId =
      meta.active_topic_id === topicId ? remaining[remaining.length - 1].id : meta.active_topic_id;

    if (nextActiveId !== meta.active_topic_id) {
      this.updateRoomMeta({ active_topic_id: nextActiveId });
    } else {
      this.broadcast('room_state', this.buildRoomState());
    }

    this.recordAudit('supervisor', 'topic_deleted', null, {
      topic_id: topicId,
      title: existing.title,
    });
    this.broadcast('topic_deleted', { id: topicId, active_topic_id: nextActiveId });
    return jsonResponse({
      ok: true,
      deleted_topic_id: topicId,
      active_topic_id: nextActiveId,
      room: this.buildRoomState(nextActiveId),
    });
  }

  private async handleUpdateSettings(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      title?: string;
      topic?: string;
      supervisor_name?: string;
      supervisor_title?: string;
      mode?: RoomMode;
      ui_theme?: UiTheme;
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

    const agents = this.getAgentRows();
    if ((body.muse_a_name !== undefined || body.muse_a_role !== undefined) && agents.muse_a) {
      const nextAName = body.muse_a_name?.trim().slice(0, 32) || agents.muse_a.name;
      this.sql.exec(
        `UPDATE agents SET name = ?, role = ? WHERE id = 'muse_a'`,
        nextAName,
        body.muse_a_role?.trim() ?? agents.muse_a.role
      );
      if (nextAName !== agents.muse_a.name) {
        this.sql.exec(`UPDATE messages SET sender_name = ? WHERE sender = 'muse_a'`, nextAName);
      }
    }
    if ((body.muse_b_name !== undefined || body.muse_b_role !== undefined) && agents.muse_b) {
      const nextBName = body.muse_b_name?.trim().slice(0, 32) || agents.muse_b.name;
      this.sql.exec(
        `UPDATE agents SET name = ?, role = ? WHERE id = 'muse_b'`,
        nextBName,
        body.muse_b_role?.trim() ?? agents.muse_b.role
      );
      if (nextBName !== agents.muse_b.name) {
        this.sql.exec(`UPDATE messages SET sender_name = ? WHERE sender = 'muse_b'`, nextBName);
      }
    }

    const meta = this.getMetaRow();
    const activeTopic = this.resolveTopicRow(meta.active_topic_id);
    const nextMode: RoomMode =
      body.mode && VALID_ROOM_MODES.includes(body.mode) ? body.mode : meta.mode;
    const nextTheme: UiTheme =
      body.ui_theme && VALID_UI_THEMES.includes(body.ui_theme)
        ? body.ui_theme
        : meta.ui_theme || 'paper';

    const nextSupervisorName =
      body.supervisor_name !== undefined
        ? body.supervisor_name.trim().slice(0, 32) || '監督者'
        : meta.supervisor_name;

    if (nextSupervisorName !== meta.supervisor_name) {
      this.sql.exec(
        `UPDATE messages SET sender_name = ? WHERE sender = 'supervisor'`,
        nextSupervisorName
      );
    }

    const modeSwitchedToDispatchOnly =
      nextMode === 'dispatch_only' &&
      meta.mode !== 'dispatch_only' &&
      activeTopic.phase === 'DISCUSSING';

    this.updateRoomMeta({
      title: body.title?.trim().slice(0, 48) || meta.title,
      supervisor_name: nextSupervisorName,
      supervisor_title:
        body.supervisor_title !== undefined
          ? body.supervisor_title.trim().slice(0, 20) || '監督者'
          : meta.supervisor_title,
      mode: nextMode,
      ui_theme: nextTheme,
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

    if (body.topic !== undefined && body.topic.trim()) {
      this.updateTopicState(activeTopic.id, { title: body.topic.trim() });
    }
    if (modeSwitchedToDispatchOnly) {
      this.updateTopicState(activeTopic.id, { phase: 'IDLE', next_speaker: null });
    }

    if (body.mode && nextMode !== meta.mode) {
      this.recordAudit('supervisor', 'room_mode_changed', null, { from: meta.mode, to: nextMode });
      this.postSystem(MODE_SWITCH_NOTICE[nextMode], undefined, activeTopic.id);
    }

    return jsonResponse({ ok: true, room: this.buildRoomState() });
  }

  private handleGetSecurityStatus(): Response {
    const now = Date.now();
    const agentList = this.getAgentRowList();
    const defaultRoom = (this.env.DEFAULT_ROOM_ID || 'main').trim() || 'main';
    const allowedRooms = (this.env.ALLOWED_ROOMS || defaultRoom)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const status: SecurityStatus = {
      supervisor_token_configured: isUsableSecret(this.env.SUPERVISOR_TOKEN),
      supervisor_token_fingerprint: this.envFingerprints.supervisor,
      supervisor_token_length: isUsableSecret(this.env.SUPERVISOR_TOKEN)
        ? this.env.SUPERVISOR_TOKEN.trim().length
        : 0,
      cf_access_enabled: Boolean(
        this.env.CF_ACCESS_TEAM_DOMAIN?.trim() &&
          this.env.CF_ACCESS_AUD?.trim() &&
          this.env.CF_ACCESS_ALLOWED_EMAIL?.trim()
      ),
      allowed_rooms: allowedRooms,
      env_fallbacks: {
        muse_a: {
          configured: isUsableSecret(this.env.MUSE_A_TOKEN),
          fingerprint: this.envFingerprints.muse_a,
        },
        muse_b: {
          configured: isUsableSecret(this.env.MUSE_B_TOKEN),
          fingerprint: this.envFingerprints.muse_b,
        },
      },
      members: agentList.map((row) => {
        const p = this.formatAgentPresence(row, now);
        return {
          id: p.id,
          name: p.name,
          role: p.role,
          color: p.color,
          enabled: p.enabled,
          token_source: p.token_source,
          token_fingerprint: p.token_fingerprint,
          token_updated_at: p.token_updated_at,
          last_seen_at: p.last_seen_at,
          state: p.state,
        };
      }),
    };

    return jsonResponse({ ok: true, security: status });
  }

  private async isTokenAlreadyInUse(plainToken: string): Promise<boolean> {
    const candidate = plainToken.trim();
    if (
      isUsableSecret(this.env.SUPERVISOR_TOKEN) &&
      timingSafeEquals(candidate, this.env.SUPERVISOR_TOKEN.trim())
    ) {
      return true;
    }
    for (const id of ['muse_a', 'muse_b'] as AgentId[]) {
      const envToken = this.getEnvFallbackToken(id);
      if (envToken && timingSafeEquals(candidate, envToken)) return true;
    }
    const candidateHash = await sha256Hex(candidate);
    for (const ag of this.getAgentRowList()) {
      if (ag.token_hash && timingSafeEquals(candidateHash, ag.token_hash)) return true;
    }
    return false;
  }

  private async handleCreateMember(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      id?: string;
      name?: string;
      role?: string;
      color?: AgentColor;
      custom_token?: string;
    } | null;

    if (!body || !body.name?.trim()) {
      return errorResponse('請輸入與會者名稱');
    }

    const existingList = this.getAgentRowList();
    let id: string | null = null;
    if (body.id?.trim()) {
      id = sanitizeAgentId(body.id);
      if (!id) {
        return errorResponse(
          '與會者 ID 需為 2–32 字元小寫英文、數字、底線或連字號，且不可使用系統保留字',
          400,
          'INVALID_MEMBER_ID'
        );
      }
    } else {
      let idx = existingList.length + 1;
      while (true) {
        const letter = idx <= 26 ? String.fromCharCode(96 + idx) : String(idx);
        const candidate = `muse_${letter}`;
        if (!existingList.some((a) => a.id === candidate)) {
          id = candidate;
          break;
        }
        idx += 1;
      }
    }

    if (existingList.some((a) => a.id === id)) {
      return errorResponse(`與會者 ID「${id}」已存在`, 409, 'MEMBER_EXISTS');
    }

    let plainToken = '';
    if (body.custom_token && body.custom_token.trim()) {
      if (!isUsableSecret(body.custom_token)) {
        return errorResponse('自訂 Token 至少需 16 字元且不可使用範本字串', 400, 'WEAK_TOKEN');
      }
      plainToken = body.custom_token.trim();
      if (await this.isTokenAlreadyInUse(plainToken)) {
        return errorResponse(
          '此 Token 已被管理者或其他與會者使用，請換一組',
          409,
          'TOKEN_IN_USE'
        );
      }
    } else {
      plainToken = generateHighEntropyToken(id.slice(0, 8));
    }

    const tokenHash = await sha256Hex(plainToken);
    const tokenFingerprint = fingerprintFromHash(tokenHash);
    const color = normalizeAgentColor(body.color, existingList.length);
    const maxSort = existingList.reduce((acc, a) => Math.max(acc, a.sort_order), 0);
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO agents (
        id, name, role, color, enabled, state, last_seen_at, cursor_msg_id, handled_turn_seq,
        token_hash, token_fingerprint, token_updated_at, sort_order
      ) VALUES (?, ?, ?, ?, 1, 'offline', NULL, 0, 0, ?, ?, ?, ?)`,
      id,
      body.name.trim().slice(0, 32),
      (body.role || '協作與會者').trim().slice(0, 64),
      color,
      tokenHash,
      tokenFingerprint,
      now,
      maxSort + 1
    );

    this.recordAudit('supervisor', 'member_created', null, {
      member_id: id,
      name: body.name.trim(),
      color,
      token_fingerprint: tokenFingerprint,
    });

    const room = this.buildRoomState();
    this.broadcast('room_state', room);

    return jsonResponse(
      {
        ok: true,
        member: room.agents[id],
        one_time_token: plainToken,
        token_fingerprint: tokenFingerprint,
        room,
      },
      201
    );
  }

  private async handleUpdateMember(memberId: string, request: Request): Promise<Response> {
    const existing = this.getAgentRows()[memberId];
    if (!existing) return errorResponse(`Member ${memberId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => null)) as {
      name?: string;
      role?: string;
      color?: AgentColor;
      enabled?: boolean;
    } | null;
    if (!body) return errorResponse('Invalid JSON');

    const nextName =
      body.name !== undefined ? body.name.trim().slice(0, 32) || existing.name : existing.name;
    const nextRole =
      body.role !== undefined ? body.role.trim().slice(0, 64) : existing.role;
    const nextColor =
      body.color !== undefined ? normalizeAgentColor(body.color, existing.sort_order) : existing.color;
    const nextEnabled =
      typeof body.enabled === 'boolean' ? (body.enabled ? 1 : 0) : existing.enabled;

    this.sql.exec(
      `UPDATE agents SET name = ?, role = ?, color = ?, enabled = ? WHERE id = ?`,
      nextName,
      nextRole,
      nextColor,
      nextEnabled,
      memberId
    );

    if (nextName !== existing.name) {
      this.sql.exec(`UPDATE messages SET sender_name = ? WHERE sender = ?`, nextName, memberId);
    }

    if (nextEnabled === 0) {
      this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
      this.closeMemberSockets(memberId, 'Member disabled');
    }

    this.recordAudit('supervisor', 'member_updated', null, {
      member_id: memberId,
      name: nextName,
      enabled: nextEnabled === 1,
    });

    const room = this.buildRoomState();
    this.broadcast('room_state', room);
    return jsonResponse({ ok: true, member: room.agents[memberId], room });
  }

  private async handleRotateMemberToken(memberId: string, request: Request): Promise<Response> {
    const existing = this.getAgentRows()[memberId];
    if (!existing) return errorResponse(`Member ${memberId} not found`, 404, 'NOT_FOUND');

    const body = (await request.json().catch(() => ({}))) as {
      mode?: 'generate' | 'custom' | 'reset_env';
      custom_token?: string;
    };

    const mode = body.mode || (body.custom_token ? 'custom' : 'generate');
    const now = Date.now();

    if (mode === 'reset_env') {
      if (!this.getEnvFallbackToken(memberId)) {
        return errorResponse(
          '此與會者沒有對應的 Cloudflare Secret 備援，無法重置為環境密鑰',
          400,
          'NO_ENV_FALLBACK'
        );
      }
      this.sql.exec(
        `UPDATE agents SET token_hash = NULL, token_fingerprint = NULL, token_updated_at = ? WHERE id = ?`,
        now,
        memberId
      );
      this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
      this.closeMemberSockets(memberId, 'Token reset');
      this.recordAudit('supervisor', 'member_token_reset_to_env', null, { member_id: memberId });
      const room = this.buildRoomState();
      this.broadcast('room_state', room);
      return jsonResponse({
        ok: true,
        mode: 'reset_env',
        token_fingerprint: this.getEnvFallbackFingerprint(memberId),
        room,
      });
    }

    let plainToken = '';
    if (mode === 'custom') {
      if (!isUsableSecret(body.custom_token)) {
        return errorResponse('新 Token 至少需 16 字元且不可使用範本字串', 400, 'WEAK_TOKEN');
      }
      plainToken = body.custom_token.trim();
      if (await this.isTokenAlreadyInUse(plainToken)) {
        return errorResponse(
          '此 Token 已被管理者或其他與會者使用，請換一組',
          409,
          'TOKEN_IN_USE'
        );
      }
    } else {
      plainToken = generateHighEntropyToken(memberId.slice(0, 8));
    }

    const tokenHash = await sha256Hex(plainToken);
    const tokenFingerprint = fingerprintFromHash(tokenHash);

    this.sql.exec(
      `UPDATE agents SET token_hash = ?, token_fingerprint = ?, token_updated_at = ? WHERE id = ?`,
      tokenHash,
      tokenFingerprint,
      now,
      memberId
    );
    this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
    this.closeMemberSockets(memberId, 'Token rotated');

    this.recordAudit('supervisor', 'member_token_rotated', null, {
      member_id: memberId,
      mode,
      token_fingerprint: tokenFingerprint,
    });

    const room = this.buildRoomState();
    this.broadcast('room_state', room);

    return jsonResponse({
      ok: true,
      mode,
      one_time_token: plainToken,
      token_fingerprint: tokenFingerprint,
      room,
    });
  }

  private handleDeleteMember(memberId: string): Response {
    const existing = this.getAgentRows()[memberId];
    if (!existing) return errorResponse(`Member ${memberId} not found`, 404, 'NOT_FOUND');

    const remaining = this.getAgentRowList().filter((a) => a.id !== memberId);
    if (remaining.length === 0) {
      return errorResponse('至少需保留一位與會者', 400, 'LAST_MEMBER');
    }

    this.sql.exec(`DELETE FROM agents WHERE id = ?`, memberId);
    this.sql.exec(`DELETE FROM ws_tickets WHERE role = ?`, memberId);
    this.closeMemberSockets(memberId, 'Member removed');
    delete this.liveSeenAt[memberId];
    delete this.lastPersistedSeenAt[memberId];

    this.recordAudit('supervisor', 'member_deleted', null, {
      member_id: memberId,
      name: existing.name,
    });
    const room = this.buildRoomState();
    this.broadcast('room_state', room);
    return jsonResponse({ ok: true, deleted_member_id: memberId, room });
  }

  private handlePoll(url: URL, agent: AgentId): Response {
    const since = Math.max(0, Number(url.searchParams.get('since') || '0') || 0);
    const stateParam = url.searchParams.get('state') as AgentActivityState | null;
    const requestedTopic = url.searchParams.get('topic');

    this.touchAgentPresence(agent, {
      state:
        stateParam && ['idle', 'thinking', 'working'].includes(stateParam)
          ? stateParam
          : undefined,
      cursorMsgId: since,
    });

    // Bare poll (since=0) must not replay history: fall back to the agent's
    // stored cursor so already-answered supervisor messages stay read.
    // (2026-12-21: since=0 returned the latest 50, so a stale EXECUTING
    // topic reported should_wake forever and masked newer topics.)
    const agentRow = this.getAgentRows()[agent];
    const effectiveSince = since > 0 ? since : agentRow?.cursor_msg_id ?? 0;

    const primaryTopic = this.resolveTopicRow(requestedTopic);
    // Evaluate every topic (unless pinned) and pick the pending wake with
    // the newest triggering message, instead of the first quiet-primary
    // fallback that a stale topic could hijack.
    const candidates = requestedTopic ? [primaryTopic] : this.getTopicRows();
    let chosenTopic = primaryTopic;
    let unread = this.getMessages(50, effectiveSince, primaryTopic.id);
    let tasks = this.getTasks(primaryTopic.id);
    let decision = this.evaluateWakeForTopic(agent, primaryTopic, unread, tasks);
    const pendingTopics: Array<{ topic_id: string; wake_reason: string | null; wake_key: string | null }> = [];

    for (const candidate of candidates) {
      const candTasks = candidate.id === primaryTopic.id ? tasks : this.getTasks(candidate.id);
      const candUnread =
        candidate.id === primaryTopic.id ? unread : this.getMessages(50, effectiveSince, candidate.id);
      const candDecision =
        candidate.id === primaryTopic.id
          ? decision
          : this.evaluateWakeForTopic(agent, candidate, candUnread, candTasks);
      if (!candDecision.should_wake) continue;
      pendingTopics.push({
        topic_id: candidate.id,
        wake_reason: candDecision.wake_reason,
        wake_key: candDecision.wake_key,
      });
      const better =
        !decision.should_wake ||
        candDecision.wake_msg_id > decision.wake_msg_id ||
        (candDecision.wake_msg_id === decision.wake_msg_id &&
          candidate.id === primaryTopic.id &&
          chosenTopic.id !== primaryTopic.id);
      if (better) {
        chosenTopic = candidate;
        unread = candUnread;
        tasks = candTasks;
        decision = candDecision;
      }
    }

    // Explicit supervisor wake-button requests are first-class wake events:
    // they fire regardless of phase / next_speaker / @mentions. A request
    // already acked as read is being handled, so it does not re-wake; a
    // hook_awake with no read for 90s re-wakes (hook fired, agent died).
    const pendingWakes = this.getPendingWakesForAgent(agent);
    const nowMs = Date.now();
    const eligibleWakes = pendingWakes.filter(
      (w) =>
        (!requestedTopic || w.topic_id === requestedTopic) &&
        (w.status === 'pending' ||
          (w.status === 'hook_awake' &&
            w.hook_awake_at !== null &&
            nowMs - w.hook_awake_at >= WAKE_REWAKE_HOOK_MS))
    );
    if (eligibleWakes.length > 0) {
      const wake = eligibleWakes[eligibleWakes.length - 1];
      const wakeTopic = this.getTopicRow(wake.topic_id);
      if (wakeTopic) {
        chosenTopic = wakeTopic;
        unread = this.getMessages(50, effectiveSince, wakeTopic.id);
        tasks = this.getTasks(wakeTopic.id);
        decision = {
          should_wake: true,
          wake_reason: 'supervisor_wake_request',
          wake_key: `wake:${wake.id}`,
          suggested_poll_ms: 2_000,
          wake_msg_id: 0,
        };
        if (!pendingTopics.some((t) => t.topic_id === wakeTopic.id)) {
          pendingTopics.push({
            topic_id: wakeTopic.id,
            wake_reason: 'supervisor_wake_request',
            wake_key: `wake:${wake.id}`,
          });
        }
      }
    }

    const myTasks = tasks.filter((t) => t.assignee === agent || t.reviewer === agent);
    const meta = this.getMetaRow();

    const resp: PollResponse = {
      ok: true,
      agent,
      topic_id: chosenTopic.id,
      server_time: Date.now(),
      room: this.buildRoomState(chosenTopic.id),
      mode_guidance: MODE_GUIDANCE[meta.mode || 'discuss_and_dispatch'],
      should_wake: decision.should_wake,
      wake_reason: decision.wake_reason,
      wake_key: decision.wake_key,
      suggested_poll_ms: decision.suggested_poll_ms,
      unread_messages: meta.mode === 'dispatch_only' ? [] : unread,
      pending_topics: pendingTopics,
      pending_wakes: pendingWakes,
      my_tasks: myTasks,
    };

    if (decision.should_wake) {
      if (meta.mode !== 'dispatch_only') {
        resp.recent_context = this.getMessages(25, 0, chosenTopic.id);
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


  private handleExportConversation(url: URL): Response {
    const format = url.searchParams.get('format') === 'txt' ? 'txt' : 'md';
    const topicParam = url.searchParams.get('topic') || undefined;
    const meta = this.getMetaRow();
    const topics = this.buildTopicSummaries().filter(
      (t) => !topicParam || t.id === topicParam
    );
    if (topicParam && topics.length === 0) {
      return errorResponse(`Topic ${topicParam} not found`, 404, 'NOT_FOUND');
    }
    const messages = topicParam
      ? this.getMessages(10000, 0, topicParam)
      : this.getAllMessages(10000);
    const tasks = this.getTasks('all').filter(
      (t) => !topicParam || t.topic_id === topicParam
    );
    const fmtTime = (ms: number) =>
      new Intl.DateTimeFormat('zh-TW', {
        timeZone: 'Asia/Taipei',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      }).format(new Date(ms));
    const lines: string[] = [];
    if (format === 'md') {
      lines.push(`# ${meta.title} — 對話匯出`, '');
      lines.push(`- 匯出時間：${fmtTime(Date.now())}（Asia/Taipei）`);
      lines.push(`- 範圍：${topicParam ? topics[0].title : '全部議題'}（${messages.length} 則訊息）`, '');
    } else {
      lines.push(`${meta.title} — 對話匯出`);
      lines.push(`匯出時間：${fmtTime(Date.now())}（Asia/Taipei）`);
      lines.push(`範圍：${topicParam ? topics[0].title : '全部議題'}（${messages.length} 則訊息）`, '');
    }
    for (const topic of topics) {
      lines.push(format === 'md' ? `## 議題：${topic.title}` : `=== 議題：${topic.title} ===`, '');
      const topicMsgs = messages.filter((m) => m.topic_id === topic.id);
      if (topicMsgs.length === 0) lines.push('（無訊息）', '');
      for (const m of topicMsgs) {
        const reply = m.meta?.reply_to_id ? `（回覆 #${m.meta.reply_to_id}）` : '';
        if (format === 'md') {
          lines.push(`**[${fmtTime(m.created_at)}] ${m.sender_name}**${reply}：`, '', m.content, '');
        } else {
          lines.push(`[${fmtTime(m.created_at)}] ${m.sender_name}${reply}：${m.content}`, '');
        }
      }
      const topicTasks = tasks.filter((t) => t.topic_id === topic.id);
      if (topicTasks.length > 0) {
        lines.push(format === 'md' ? '### 任務卡' : '--- 任務卡 ---', '');
        for (const t of topicTasks) {
          lines.push(
            format === 'md'
              ? `- **${t.id}** ${t.title}（${t.status}，負責：${t.assignee}${t.reviewer ? `，複核：${t.reviewer}` : ''}）`
              : `- ${t.id} ${t.title}（${t.status}，負責：${t.assignee}${t.reviewer ? `，複核：${t.reviewer}` : ''}）`
          );
          if (t.description) lines.push(`  - 說明：${t.description}`);
          if (t.deliverable) lines.push(`  - 交付：${t.deliverable}`);
          if (t.forbidden) lines.push(`  - 禁止：${t.forbidden}`);
        }
        lines.push('');
      }
    }
    const body = lines.join('\n');
    const date = new Date().toISOString().slice(0, 10);
    return new Response(body, {
      headers: {
        'content-type': format === 'md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="war-room-conversation-${date}.${format}"`,
        'cache-control': 'no-store',
      },
    });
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

    // Auth verification endpoint (supports Supervisor OR any enabled participant token!)
    if (path === '/api/auth/check' && method === 'GET') {
      const hasExplicitToken = Boolean(request.headers.get('X-WarRoom-Internal-Token'));
      const role = await this.authenticateRequest(request);
      if (!role) {
        return jsonResponse(
          {
            ok: false,
            authenticated: false,
            error: hasExplicitToken ? 'Token 無效或已停用，請重新確認' : undefined,
          },
          hasExplicitToken ? 401 : 200
        );
      }
      return jsonResponse({
        ok: true,
        authenticated: true,
        role,
        me: this.buildViewerIdentity(role),
      });
    }

    if (path === '/api/ws') {
      const ticket = url.searchParams.get('ticket');
      let role = await this.authenticateRequest(request);
      if (!role && ticket) role = this.consumeWsTicket(ticket);
      if (!role) return errorResponse('Invalid or expired WebSocket ticket', 401, 'UNAUTHORIZED');
      return this.handleWebSocketUpgrade(request, role, url.searchParams.get('topic') || undefined);
    }

    const role = await this.authenticateRequest(request);
    if (!role) {
      return errorResponse('Unauthorized: invalid or missing token', 401, 'UNAUTHORIZED');
    }

    if (path === '/api/ws-ticket' && method === 'POST') return this.handleCreateWsTicket(role);

    if (path === '/api/snapshot' && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 10, 300, 120);
      const topicParam = url.searchParams.get('topic') || undefined;
      const snap = this.getSnapshot(role, limit, topicParam);
      return jsonResponse({ ok: true, role, ...snap });
    }

    if (path === '/api/poll' && method === 'GET') {
      if (role === 'supervisor') {
        return errorResponse(
          'Poll endpoint is for room participants; use /api/snapshot or /api/ws for supervisor',
          400
        );
      }
      return this.handlePoll(url, role);
    }

    if (path === '/api/wake' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleCreateWake(request);
    }
    const wakeAckMatch = path.match(/^\/api\/wake\/(\d+)\/ack$/);
    if (wakeAckMatch && method === 'POST') {
      if (role === 'supervisor') {
        return errorResponse('Only the woken participant can ack', 403, 'FORBIDDEN');
      }
      return this.handleWakeAck(Number(wakeAckMatch[1]), request, role);
    }

    if (path === '/api/agent/state' && method === 'POST') {
      if (role === 'supervisor') {
        return errorResponse('Only participants can report agent state', 403, 'FORBIDDEN');
      }
      return this.handleAgentState(request, role);
    }

    if (path === '/api/messages' && method === 'GET') {
      const meta = this.getMetaRow();
      if (role !== 'supervisor' && meta.mode === 'dispatch_only') {
        return jsonResponse({ ok: true, messages: [] });
      }
      const since = Math.max(0, Number(url.searchParams.get('since') || '0') || 0);
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
      const topicId = url.searchParams.get('topic') || undefined;
      return jsonResponse({ ok: true, messages: this.getMessages(limit, since, topicId) });
    }

    if (path === '/api/messages' && method === 'POST') return this.handlePostMessage(request, role);

    const msgMatch = path.match(/^\/api\/messages\/(\d+)$/);
    if (msgMatch && method === 'DELETE') {
      return this.handleDeleteMessage(Number(msgMatch[1]), role);
    }

    if (path === '/api/tasks' && method === 'GET') {
      const topicParam = url.searchParams.get('topic') || undefined;
      return jsonResponse({ ok: true, tasks: this.getTasks(topicParam) });
    }
    if (path === '/api/tasks' && method === 'POST') return this.handleCreateTask(request, role);

    const taskMatch = path.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)$/);
    if (taskMatch) {
      const taskId = taskMatch[1];
      if (method === 'PATCH') return this.handleUpdateTask(request, taskId, role);
      if (method === 'DELETE') return this.handleDeleteTask(taskId, role);
    }

    // Topic management routes
    if (path === '/api/topics' && method === 'GET') {
      return jsonResponse({
        ok: true,
        active_topic_id: this.getMetaRow().active_topic_id,
        topics: this.buildTopicSummaries(),
      });
    }
    if (path === '/api/topics' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleCreateTopic(request);
    }
    const topicMatch = path.match(/^\/api\/topics\/([A-Za-z0-9_-]+)$/);
    if (topicMatch) {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const topicId = topicMatch[1];
      if (method === 'PATCH') return this.handleUpdateTopic(topicId, request);
      if (method === 'DELETE') return this.handleDeleteTopic(topicId);
    }

    // Unlimited participants & token rotation routes (Supervisor only)
    if (path === '/api/security-status' && method === 'GET') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleGetSecurityStatus();
    }
    if (path === '/api/members' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleCreateMember(request);
    }
    const memberTokenMatch = path.match(/^\/api\/members\/([A-Za-z0-9_-]+)\/token$/);
    if (memberTokenMatch && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleRotateMemberToken(memberTokenMatch[1], request);
    }
    const memberMatch = path.match(/^\/api\/members\/([A-Za-z0-9_-]+)$/);
    if (memberMatch) {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      if (method === 'PATCH') return this.handleUpdateMember(memberMatch[1], request);
      if (method === 'DELETE') return this.handleDeleteMember(memberMatch[1]);
    }

    // Supervisor-only room control & governance endpoints
    if (path === '/api/room/confirm' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const body = (await request.json().catch(() => ({}))) as { topic_id?: string };
      return this.handleConfirmTasks(body.topic_id);
    }
    if (path === '/api/room/pause' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const body = (await request.json().catch(() => ({}))) as { topic_id?: string };
      return this.handlePause(body.topic_id);
    }
    if (path === '/api/room/resume' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const body = (await request.json().catch(() => ({}))) as {
        speaker?: AgentId;
        topic_id?: string;
      };
      return this.handleResume(body.speaker, body.topic_id);
    }
    if (path === '/api/room/extend-turns' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const body = (await request.json().catch(() => ({}))) as {
        extra?: number;
        topic_id?: string;
      };
      return this.handleExtendTurns(clampInt(body.extra, 1, 12, 4), body.topic_id);
    }
    if (path === '/api/room/settings' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleUpdateSettings(request);
    }
    if (path === '/api/room/new-topic' && method === 'POST') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleCreateTopic(request);
    }
    if (path === '/api/audit' && method === 'GET') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      const limit = clampInt(url.searchParams.get('limit'), 1, 500, 100);
      return jsonResponse({ ok: true, events: this.getAuditEvents(limit) });
    }
    if (path === '/api/export/conversation' && method === 'GET') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return this.handleExportConversation(url);
    }
    if (path === '/api/export' && method === 'GET') {
      if (role !== 'supervisor') return errorResponse('Supervisor only', 403, 'FORBIDDEN');
      return jsonResponse({
        ok: true,
        exported_at: new Date().toISOString(),
        room: this.buildRoomState(),
        topics: this.buildTopicSummaries(),
        all_tasks: this.getTasks('all'),
        messages: url.searchParams.get('topic')
          ? this.getMessages(1000, 0, url.searchParams.get('topic') || undefined)
          : this.getAllMessages(1000),
        audit_events: this.getAuditEvents(500),
      });
    }

    return errorResponse(`Route not found: ${method} ${path}`, 404, 'NOT_FOUND');
  }
}

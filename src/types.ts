export type AgentId = string;
export type AuthRole = 'supervisor' | AgentId;
export type SenderId = AuthRole | 'system';

export type RoomMode =
  | 'discuss_and_dispatch'
  | 'brainstorm'
  | 'debate_review'
  | 'standup_sync'
  | 'dispatch_only';

export type UiTheme = 'paper' | 'midnight' | 'sage' | 'lavender';

export type RoomPhase =
  | 'IDLE'
  | 'DISCUSSING'
  | 'AWAITING_CONFIRM'
  | 'EXECUTING'
  | 'PAUSED';

export type MessageKind =
  | 'chat'
  | 'proposal'
  | 'update'
  | 'review'
  | 'decision'
  | 'system'
  | 'pass';

export type MessageTarget = 'all' | 'supervisor' | AgentId;

export type TaskStatus =
  | 'proposed'
  | 'assigned'
  | 'in_progress'
  | 'review'
  | 'done'
  | 'blocked'
  | 'expired';

export type AgentActivityState = 'offline' | 'idle' | 'thinking' | 'working';

export type AgentColor =
  | 'teal'
  | 'amber'
  | 'indigo'
  | 'rose'
  | 'emerald'
  | 'violet'
  | 'sky'
  | 'slate';

export type AgentKind = 'builtin' | 'external';

// Permission hierarchy (T-011, narrowed by T-012), four tiers:
// review/discuss - ordinary member: chat, plus review ONLY when a
//            supervisor newly assigns them as reviewer; never execute
// execute  - builtin or supervisor-trusted member: take tasks, review
// supervisor - appointed by the root supervisor: ONLY create tasks,
//            confirm tasks, and assign assignee/reviewer. Every other
//            management power (trust/level changes, wake, pause/resume,
//            topics, delete, settings) is root-only; audit is public
//            read-only for every member. Demoting their trust clears
//            both execute and appointed-supervisor status at once:
//            one member, one level, no suspended state.
// root_supervisor - the original supervisor (master token / CF Access):
//            everything, including appointing/revoking supervisors
export type PermissionLevel =
  | 'discuss'
  | 'review'
  | 'execute'
  | 'supervisor'
  | 'root_supervisor';

export interface AgentPresence {
  id: AgentId;
  kind: AgentKind;
  trusted: boolean;
  appointed_supervisor: boolean;
  is_human: boolean;
  permission_level: PermissionLevel;
  name: string;
  role: string;
  color: AgentColor;
  enabled: boolean;
  state: AgentActivityState;
  last_seen_at: number | null;
  cursor_msg_id: number;
  handled_turn_seq: number;
  token_source: 'custom' | 'env' | 'none';
  token_updated_at: number | null;
  sort_order: number;
}

export interface ViewerIdentity {
  id: AuthRole;
  name: string;
  title: string;
  role: string;
  color: AgentColor | 'supervisor';
  is_supervisor: boolean;
  is_root_supervisor: boolean;
  permission_level: PermissionLevel;
}

export interface TopicSummary {
  id: string;
  title: string;
  phase: RoomPhase;
  message_count: number;
  task_count: number;
  proposed_count: number;
  created_at: number;
  updated_at: number;
}

export interface RoomState {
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
  single_target_mode: boolean;
  ai_turns_used: number;
  max_ai_turns: number;
  exec_pings_used: number;
  max_exec_pings: number;
  daily_dispatches_used: number;
  max_daily_dispatches: number;
  lease_minutes: number;
  agent_order: AgentId[];
  agents: Record<AgentId, AgentPresence>;
  topics: TopicSummary[];
  updated_at: number;
}

export interface MessageReplyMeta {
  reply_to_id?: number;
  reply_to_sender?: string;
  reply_to_sender_id?: SenderId;
  reply_to_excerpt?: string;
  ready_for_confirm?: boolean;
  [key: string]: unknown;
}

export interface ChatMessage {
  id: number;
  topic_id: string;
  sender: SenderId;
  sender_name: string;
  kind: MessageKind;
  content: string;
  target: MessageTarget;
  client_msg_id: string | null;
  meta: MessageReplyMeta | null;
  created_at: number;
}

export interface TaskItem {
  id: string;
  topic_id: string;
  title: string;
  description: string;
  forbidden: string;
  // Empty string = unassigned, awaiting supervisor disposition
  // (reassign / freeze / complete) after the assignee was demoted
  // from trusted to an ordinary discuss-only member (T-010).
  assignee: AgentId;
  reviewer: AgentId | 'supervisor' | null;
  // True only while the reviewer seat is a system pre-fill on an
  // unconfirmed draft (a suggestion, not a supervisor decision).
  // Cleared when a supervisor explicitly sets/confirms the reviewer.
  reviewer_is_suggestion: boolean;
  // Parked publicly awaiting a supervisor decision (reassign / freeze /
  // complete / delete). Set on demotion unassignment and whenever an
  // invalid reviewer seat is vacated instead of auto-replaced (T-011).
  awaiting_supervisor_disposition: boolean;
  status: TaskStatus;
  proposed_by: SenderId;
  confirmed_by_supervisor: boolean;
  scope_hash: string;
  confirmed_scope_hash: string | null;
  lease_expires_at: number | null;
  deliverable: string;
  progress_note: string;
  created_at: number;
  updated_at: number;
}

export interface AuditEvent {
  id: number;
  task_id: string | null;
  actor: SenderId;
  action: string;
  detail: Record<string, unknown> | null;
  created_at: number;
}

export interface SecurityStatus {
  supervisor_token_configured: boolean;
  cf_access_enabled: boolean;
  allowed_rooms: string[];
  env_fallbacks: {
    muse_a: { configured: boolean };
    muse_b: { configured: boolean };
  };
  members: Array<{
    id: AgentId;
    name: string;
    role: string;
    color: AgentColor;
    enabled: boolean;
    kind: AgentKind;
    trusted: boolean;
    appointed_supervisor: boolean;
    is_human: boolean;
    permission_level: PermissionLevel;
    token_source: 'custom' | 'env' | 'none';
    token_updated_at: number | null;
    last_seen_at: number | null;
    state: AgentActivityState;
  }>;
}

export type WakeStatus =
  | 'pending'
  | 'hook_awake'
  | 'read'
  | 'replied'
  | 'blocked_by_turn'
  | 'expired';

export interface WakeRequest {
  id: number;
  topic_id: string;
  topic_title: string;
  target: AgentId;
  requested_by: SenderId;
  requested_at: number;
  status: WakeStatus;
  hook_awake_at: number | null;
  read_at: number | null;
  replied_at: number | null;
  reply_message_id: number | null;
  expired_at: number | null;
  late_reply: boolean;
  note: string | null;
  updated_at: number;
}

export interface RoomSnapshot {
  me: ViewerIdentity;
  topic_id: string;
  room: RoomState;
  messages: ChatMessage[];
  tasks: TaskItem[];
  wake_requests: WakeRequest[];
  server_time: number;
}

export interface PollResponse {
  ok: true;
  agent: AgentId;
  topic_id: string;
  server_time: number;
  room: RoomState;
  mode_guidance: string;
  should_wake: boolean;
  wake_reason: string | null;
  wake_key: string | null;
  suggested_poll_ms: number;
  unread_messages: ChatMessage[];
  pending_topics?: Array<{ topic_id: string; wake_reason: string | null; wake_key: string | null }>;
  pending_wakes: WakeRequest[];
  recent_context?: ChatMessage[];
  my_tasks: TaskItem[];
  all_tasks?: TaskItem[];
}

export interface Env {
  WAR_ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  SUPERVISOR_TOKEN?: string;
  MUSE_A_TOKEN?: string;
  MUSE_B_TOKEN?: string;
  // Cloudflare Access cryptographic JWT verification (all 3 required to enable Access auth)
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_ALLOWED_EMAIL?: string;
  // Room ACL whitelist (comma-separated room IDs, default "main")
  ALLOWED_ROOMS?: string;
  // Set ONLY in local .dev.vars to permit dynamic e2e-* test rooms
  ALLOW_E2E_ROOMS?: string;
  // Local e2e only: shorten wake expiry (ms); production default is 5 minutes
  WAKE_EXPIRY_MS?: string;
  // Local e2e only: shorten QR login code TTL (ms); production default is 2 minutes
  QR_CODE_TTL_MS?: string;
  DEFAULT_ROOM_ID?: string;
  DEFAULT_MUSE_A_NAME?: string;
  DEFAULT_MUSE_A_ROLE?: string;
  DEFAULT_MUSE_B_NAME?: string;
  DEFAULT_MUSE_B_ROLE?: string;
}

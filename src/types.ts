export type AgentId = 'muse_a' | 'muse_b';
export type AuthRole = 'supervisor' | AgentId;
export type SenderId = AuthRole | 'system';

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

export type MessageTarget = 'all' | 'muse_a' | 'muse_b' | 'supervisor';

export type TaskStatus =
  | 'proposed'
  | 'assigned'
  | 'in_progress'
  | 'review'
  | 'done'
  | 'blocked';

export type AgentActivityState = 'offline' | 'idle' | 'thinking' | 'working';

export interface AgentPresence {
  id: AgentId;
  name: string;
  role: string;
  state: AgentActivityState;
  last_seen_at: number | null;
  cursor_msg_id: number;
  handled_turn_seq: number;
}

export interface RoomState {
  room_id: string;
  title: string;
  topic: string;
  phase: RoomPhase;
  next_speaker: AgentId | null;
  turn_seq: number;
  single_target_mode: boolean;
  ai_turns_used: number;
  max_ai_turns: number;
  exec_pings_used: number;
  max_exec_pings: number;
  agents: Record<AgentId, AgentPresence>;
  updated_at: number;
}

export interface ChatMessage {
  id: number;
  sender: SenderId;
  sender_name: string;
  kind: MessageKind;
  content: string;
  target: MessageTarget;
  client_msg_id: string | null;
  meta: Record<string, unknown> | null;
  created_at: number;
}

export interface TaskItem {
  id: string;
  title: string;
  description: string;
  assignee: AgentId;
  reviewer: AgentId | 'supervisor' | null;
  status: TaskStatus;
  proposed_by: SenderId;
  confirmed_by_supervisor: boolean;
  deliverable: string;
  progress_note: string;
  created_at: number;
  updated_at: number;
}

export interface RoomSnapshot {
  room: RoomState;
  messages: ChatMessage[];
  tasks: TaskItem[];
  server_time: number;
}

export interface PollResponse {
  ok: true;
  agent: AgentId;
  server_time: number;
  room: RoomState;
  should_wake: boolean;
  wake_reason: string | null;
  wake_key: string | null;
  suggested_poll_ms: number;
  unread_messages: ChatMessage[];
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
  CF_ACCESS_ALLOWED_EMAIL?: string;
  DEFAULT_ROOM_ID?: string;
  DEFAULT_MUSE_A_NAME?: string;
  DEFAULT_MUSE_A_ROLE?: string;
  DEFAULT_MUSE_B_NAME?: string;
  DEFAULT_MUSE_B_ROLE?: string;
}

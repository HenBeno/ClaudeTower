import type { CommandInfo } from './command-info';
import type { DiffPreview } from './diff-preview';
export const COLLECTOR_PORT = 47821;
export const MAX_EVENTS_PER_SESSION = 200;
export const TITLE_MAX_CHARS = 60;
export const ACTIVITY_MAX_CHARS = 80;
export const PENDING_TEXT_MAX_CHARS = 200;
export const LAST_MESSAGE_MAX_CHARS = 200;
export const STALE_AFTER_MS = 10 * 60 * 1000;
export const LIVENESS_INTERVAL_MS = 30 * 1000;
export const COLOR_PALETTE = [
  '#a3e635', '#38bdf8', '#f472b6', '#fbbf24',
  '#a78bfa', '#fb923c', '#2dd4bf', '#f87171',
] as const;

export type Status =
  | 'working'
  | 'needs_permission'
  | 'needs_input'
  | 'idle'
  | 'done'
  | 'failed'
  | 'stale';

export type TaskStatus = 'pending' | 'in_progress' | 'completed';

export interface TaskItem {
  id: string;
  subject: string;
  status: TaskStatus;
}

export interface Progress {
  done: number;
  total: number;
  label?: string;
}

export interface Pending {
  kind: 'permission' | 'question';
  text: string;
  tool?: string;
  since: number;
}

export interface Subagent {
  id: string;
  type: string;
  status: 'running' | 'done';
}

export interface Session {
  id: string;
  title: string;
  project: string;
  cwd: string;
  pid?: number;
  /** AGENT_TOWER_WINDOW_ID of the VS Code window that hosts this session's terminal. */
  windowId?: string;
  color: string;
  status: Status;
  activity: string;
  lastTool?: string;
  /** Derived only from explicit task data. Undefined means "no bar". */
  progress?: Progress;
  tasks: TaskItem[];
  pending?: Pending;
  subagents: Subagent[];
  startedAt: number;
  lastEventAt: number;
  hidden: boolean;
  /** True once the title was taken from the first user prompt. */
  titled: boolean;
  /** True after Stop, StopFailure, Interrupt, or SessionEnd, until the next prompt. Late tool hooks must not reopen the turn. */
  turnClosed?: boolean;
  endReason?: string;
  eventCount: number;
  /** Short excerpt of Claude's last reply (from Stop), for the "what it finished" line. */
  lastMessage?: string;
  /** Approvals given, denials, and time Claude waited for you on a permission or question. */
  counts?: SessionCounts;
  /** Token usage read from the local transcript (collector only). */
  usage?: Usage;
}

export interface SessionCounts {
  approvals: number;
  denied: number;
  waitedMs: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** Estimated list-price cost in USD; undefined when the model is unknown. */
  costUsd?: number;
  model?: string;
}

export interface TowerEvent {
  id: string;
  sessionId: string;
  type: string;
  at: number;
  summary: string;
}

/** Raw hook stdin payload. Only fields we read are typed; everything else is ignored. */
export interface HookPayload {
  session_id: string;
  hook_event_name: string;
  cwd?: string;
  agent_id?: string;
  agent_type?: string;
  source?: string;
  reason?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  error?: string;
  is_interrupt?: boolean;
  message?: string;
  notification_type?: string;
  task_id?: string;
  task_subject?: string;
  last_assistant_message?: string;
  transcript_path?: string;
}

/** What the hook sends to the collector. */
export interface Envelope {
  at: number;
  pid?: number;
  windowId?: string;
  payload: HookPayload;
}

export interface TowerState {
  sessions: Readonly<Record<string, Session>>;
  events: Readonly<Record<string, readonly TowerEvent[]>>;
}

export const EMPTY_STATE: TowerState = { sessions: {}, events: {} };

// ---- Phase 3: approval requests raised by sessions started from the widget ----

export type RequestKind = 'permission' | 'question';
export type RequestStatus = 'pending' | 'allowed' | 'denied' | 'answered' | 'cancelled';

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  kind: RequestKind;
  toolName: string;
  /** Short human text, e.g. "Running: npm test". Never the full tool input. */
  summary: string;
  questions?: Question[];
  /** Longer text of the action (the shell command), for an expandable view. In memory only. */
  detail?: string;
  /** Set when the action looks hard to undo; the UI asks for a second click. */
  risk?: { reason: string };
  /** When the waiting hook gives up and Claude Code falls back to its own dialog. */
  expiresAt?: number;
  /** What kind of action this is, in plain words (badge, sentence, button verb). */
  command?: CommandInfo;
  /** Red/green preview for Edit / Write / MultiEdit. In memory only. */
  diff?: DiffPreview;
  status: RequestStatus;
  createdAt: number;
  decidedAt?: number;
}

export type Decision =
  | { behavior: 'allow' }
  | { behavior: 'deny'; message?: string }
  | { behavior: 'answer'; answers: Record<string, string | string[]> };

export interface Run {
  id: string;
  cwd: string;
  /** First 60 chars of the prompt. */
  title: string;
  sessionId?: string;
  /** `idle`: the turn is done and the session waits for the next message from the widget. */
  status: 'starting' | 'running' | 'idle' | 'finished' | 'failed' | 'stopped';
  error?: string;
  startedAt: number;
}

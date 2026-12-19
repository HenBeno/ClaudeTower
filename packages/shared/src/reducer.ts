import { describeTool } from './describe-tool';
import { addTask, completeTask, progressFrom, tasksFromTool } from './tasks';
import { basename, colorFor, hasMarkup, titleFromPrompt, truncate } from './text';
import {
  ACTIVITY_MAX_CHARS,
  LAST_MESSAGE_MAX_CHARS,
  MAX_EVENTS_PER_SESSION,
  PENDING_TEXT_MAX_CHARS,
  STALE_AFTER_MS,
  TITLE_MAX_CHARS,
  type Envelope,
  type HookPayload,
  type TowerEvent,
  type TowerState,
  type Pending,
  type Session,
  type SessionCounts,
} from './types';

type Patch = Partial<Omit<Session, 'id'>>;

const QUESTION_NOTIFICATIONS = new Set(['elicitation_dialog']);
const INPUT_NOTIFICATIONS = new Set(['idle_prompt', 'agent_needs_input']);

function newSession(id: string, env: Envelope): Session {
  const cwd = env.payload.cwd ?? '';
  const project = cwd ? basename(cwd) : 'unknown';
  return {
    id,
    title: project,
    project,
    cwd,
    ...(env.pid ? { pid: env.pid } : {}),
    color: colorFor(id),
    status: 'idle',
    activity: 'Session started',
    tasks: [],
    subagents: [],
    startedAt: env.at,
    lastEventAt: env.at,
    hidden: false,
    titled: false,
    eventCount: 0,
  };
}

function pendingFor(kind: Pending['kind'], text: string, tool: string | undefined, at: number): Pending {
  return { kind, text: truncate(text, PENDING_TEXT_MAX_CHARS), ...(tool ? { tool } : {}), since: at };
}

function describeRequest(p: HookPayload): string {
  return describeTool(p.tool_name ?? 'tool', p.tool_input);
}

function clearsPending(session: Session, toolName: string | undefined): boolean {
  const pending = session.pending;
  return pending !== undefined && (pending.tool === undefined || pending.tool === toolName);
}

/** Computes the session patch and a one-line log summary for an event. */
function applyEvent(s: Session, env: Envelope): { patch: Patch; summary: string } {
  const p = env.payload;
  const inSubagent = p.agent_id !== undefined;
  switch (p.hook_event_name) {
    case 'SessionStart':
      return {
        patch: { status: 'idle', activity: `Session ${p.source ?? 'started'}`, pending: undefined, endReason: undefined, hidden: false, turnClosed: false },
        summary: `Session started (${p.source ?? 'startup'})`,
      };
    case 'UserPromptSubmit': {
      const needsTitle = !s.titled || hasMarkup(s.title); // a title saved before tags were stripped gets replaced
      const derived = needsTitle && p.prompt ? titleFromPrompt(p.prompt, TITLE_MAX_CHARS) : '';
      return {
        patch: { title: derived || s.title, titled: s.titled || derived !== '', status: 'working', activity: 'Thinking', pending: undefined, turnClosed: false },
        summary: 'Prompt submitted',
      };
    }
    case 'PreToolUse': {
      const activity = truncate(describeTool(p.tool_name ?? 'tool', p.tool_input), ACTIVITY_MAX_CHARS);
      const todos = tasksFromTool(p.tool_name, p.tool_input);
      return {
        patch: {
          status: stillOpen(s),
          ...(inSubagent || s.turnClosed ? {} : { activity, lastTool: p.tool_name }),
          ...(todos ? { tasks: todos } : {}),
        },
        summary: activity,
      };
    }
    case 'PostToolUse':
      return {
        patch: {
          status: stillOpen(s),
          lastTool: inSubagent ? s.lastTool : p.tool_name,
          ...(clearsPending(s, p.tool_name) ? { pending: undefined } : {}),
        },
        summary: `Done: ${p.tool_name ?? 'tool'}`,
      };
    case 'PostToolUseFailure':
      return {
        patch: { status: stillOpen(s), ...(clearsPending(s, p.tool_name) ? { pending: undefined } : {}) },
        summary: `Failed: ${p.tool_name ?? 'tool'}: ${truncate(p.error ?? 'error', 80)}`,
      };
    case 'PermissionDenied':
      return { patch: { status: 'working', pending: undefined }, summary: `Denied: ${p.tool_name ?? 'tool'}` };
    case 'PermissionRequest': {
      const text = describeRequest(p);
      return {
        patch: { status: 'needs_permission', hidden: false, pending: pendingFor('permission', text, p.tool_name, env.at) },
        summary: `Needs permission: ${truncate(text, 80)}`,
      };
    }
    case 'Notification':
      return applyNotification(s, env);
    case 'Stop': {
      const said = p.last_assistant_message ? titleFromPrompt(p.last_assistant_message, LAST_MESSAGE_MAX_CHARS) : '';
      return { patch: { status: 'idle', activity: 'Turn finished', pending: undefined, turnClosed: true, ...(said ? { lastMessage: said } : {}) }, summary: 'Turn finished' };
    }
    case 'StopFailure':
      return {
        patch: { status: 'failed', activity: `Error: ${p.error ?? 'unknown'}`, pending: undefined, turnClosed: true },
        summary: `API error: ${p.error ?? 'unknown'}`,
      };
    case 'Interrupt': {
      // A denial in Claude's own dialog ends the turn with Interrupt (reason permission_denied), not Stop.
      const denied = p.reason === 'permission_denied';
      return {
        patch: { status: 'idle', activity: denied ? 'Permission denied' : 'Interrupted', pending: undefined, turnClosed: true },
        summary: denied ? 'Permission denied' : 'Interrupted',
      };
    }
    case 'SubagentStart': {
      const id = p.agent_id ?? `agent-${s.subagents.length}`;
      const rest = s.subagents.filter((a) => a.id !== id);
      return { patch: { subagents: [...rest, { id, type: p.agent_type ?? 'agent', status: 'running' }] }, summary: `Subagent started: ${p.agent_type ?? 'agent'}` };
    }
    case 'SubagentStop':
      return {
        patch: { subagents: s.subagents.map((a) => (a.id === p.agent_id ? { ...a, status: 'done' as const } : a)) },
        summary: `Subagent done: ${p.agent_type ?? 'agent'}`,
      };
    case 'TaskCreated':
      return p.task_id
        ? { patch: { tasks: addTask(s.tasks, p.task_id, p.task_subject ?? `Task ${p.task_id}`) }, summary: `Task created: ${truncate(p.task_subject ?? p.task_id, 60)}` }
        : { patch: {}, summary: 'Task created' };
    case 'TaskCompleted':
      return p.task_id
        ? { patch: { tasks: completeTask(s.tasks, p.task_id, p.task_subject) }, summary: `Task completed: ${truncate(p.task_subject ?? p.task_id, 60)}` }
        : { patch: {}, summary: 'Task completed' };
    case 'SessionEnd':
      return {
        patch: { status: 'done', activity: `Session ended (${p.reason ?? 'other'})`, endReason: p.reason ?? 'other', pending: undefined, turnClosed: true },
        summary: `Session ended (${p.reason ?? 'other'})`,
      };
    default:
      return { patch: {}, summary: p.hook_event_name };
  }
}

/** A tool event that arrives after the turn ended must not reopen it. A new prompt sets working again.
 *  Sessions saved before turnClosed existed still count as closed when Stop left them idle. */
function stillOpen(s: Session): Session['status'] {
  if (s.status === 'done' || s.status === 'failed') return s.status;
  if (s.turnClosed || (s.status === 'idle' && s.activity === 'Turn finished')) return s.status === 'idle' ? 'idle' : s.status;
  return 'working';
}

function applyNotification(s: Session, env: Envelope): { patch: Patch; summary: string } {
  const p = env.payload;
  const type = p.notification_type ?? '';
  const message = p.message ?? '';
  if (type === 'permission_prompt') {
    const keepRicher = s.pending?.kind === 'permission' && s.pending.tool !== undefined;
    return {
      patch: { status: 'needs_permission', hidden: false, pending: keepRicher ? s.pending : pendingFor('permission', message || 'Permission needed', undefined, env.at) },
      summary: 'Needs permission',
    };
  }
  if (QUESTION_NOTIFICATIONS.has(type)) {
    return {
      patch: { status: 'needs_input', hidden: false, pending: pendingFor('question', message || 'Asks a question', undefined, env.at) },
      summary: 'Asks a question',
    };
  }
  if (INPUT_NOTIFICATIONS.has(type)) {
    return { patch: { status: 'needs_input' }, summary: 'Waiting for input' };
  }
  return { patch: {}, summary: `Notification: ${type || 'other'}` };
}

function appendEvent(list: readonly TowerEvent[], session: Session, type: string, at: number, summary: string): TowerEvent[] {
  const event: TowerEvent = { id: `${session.id}:${session.eventCount}`, sessionId: session.id, type, at, summary };
  return [...list, event].slice(-MAX_EVENTS_PER_SESSION);
}

/** Hides earlier finished cards that belong to the same claude process (e.g. after /clear). */
function hideSupersededSessions(sessions: Readonly<Record<string, Session>>, current: Session): Record<string, Session> {
  if (current.pid === undefined) return { ...sessions };
  const next: Record<string, Session> = { ...sessions };
  for (const other of Object.values(sessions)) {
    if (other.id !== current.id && other.pid === current.pid && other.status === 'done') {
      next[other.id] = { ...other, hidden: true };
    }
  }
  return next;
}

const MAX_WAIT_COUNTED_MS = 60 * 60 * 1000;
const RAN_TOOL = new Set(['PostToolUse', 'PostToolUseFailure']);
export const NO_COUNTS: SessionCounts = { approvals: 0, denied: 0, waitedMs: 0 };

/** How a cleared wait ended: the tool ran (approved), a permission that did not run (denied), or a plain wait. */
export function waitOutcome(before: Session, after: Session, eventName: string): 'approved' | 'denied' | 'waited' | undefined {
  if (!before.pending || after.pending) return undefined;
  if (before.pending.kind !== 'permission') return 'waited';
  return RAN_TOOL.has(eventName) ? 'approved' : 'denied';
}

function nextCounts(before: Session, after: Session, env: Envelope): SessionCounts | undefined {
  const outcome = waitOutcome(before, after, env.payload.hook_event_name);
  if (!outcome || !before.pending) return before.counts;
  const c = before.counts ?? NO_COUNTS;
  return {
    approvals: c.approvals + (outcome === 'approved' ? 1 : 0),
    denied: c.denied + (outcome === 'denied' ? 1 : 0),
    waitedMs: c.waitedMs + Math.min(Math.max(0, env.at - before.pending.since), MAX_WAIT_COUNTED_MS),
  };
}

/** Pure reducer: (state, hook envelope) => new state. Never mutates its input. */
export function reduce(state: TowerState, env: Envelope): TowerState {
  const id = env.payload.session_id;
  const existing = state.sessions[id];
  const base = existing ?? newSession(id, env);
  const { patch, summary } = applyEvent(base, env);
  const merged: Session = { ...base, ...patch };
  const withPid: Session = merged.pid === undefined && env.pid ? { ...merged, pid: env.pid } : merged;
  const withWindow: Session = env.windowId ? { ...withPid, windowId: env.windowId } : withPid;
  const counts = nextCounts(base, withWindow, env);
  const updated: Session = {
    ...withWindow,
    ...(counts ? { counts } : {}),
    progress: progressFrom(withWindow.tasks),
    lastEventAt: env.at,
    eventCount: base.eventCount + 1,
  };
  const sessions =
    env.payload.hook_event_name === 'SessionStart'
      ? hideSupersededSessions(state.sessions, updated)
      : { ...state.sessions };
  sessions[id] = updated;
  return {
    sessions,
    events: { ...state.events, [id]: appendEvent(state.events[id] ?? [], base, env.payload.hook_event_name, env.at, summary) },
  };
}

export function hideSession(state: TowerState, id: string): TowerState {
  const session = state.sessions[id];
  if (!session) return state;
  return { ...state, sessions: { ...state.sessions, [id]: { ...session, hidden: true } } };
}

export function unhideSession(state: TowerState, id: string): TowerState {
  const session = state.sessions[id];
  if (!session || !session.hidden) return state;
  return { ...state, sessions: { ...state.sessions, [id]: { ...session, hidden: false } } };
}

/** Liveness sweep: dead pid => done; no event for STALE_AFTER_MS while working => stale.
 *  A session with no pid (the Windows hook could not see the process) also goes stale when it
 *  stays silent, including a permission prompt whose session already ended. */
export function applyLiveness(state: TowerState, now: number, isAlive: (pid: number) => boolean): TowerState {
  let changed = false;
  const sessions: Record<string, Session> = { ...state.sessions };
  for (const s of Object.values(state.sessions)) {
    if (s.status === 'done' || s.status === 'stale') continue;
    if (s.pid !== undefined && !isAlive(s.pid)) {
      sessions[s.id] = { ...s, status: 'done', activity: 'Process closed', endReason: 'process_closed', pending: undefined };
      changed = true;
    } else if (s.status === 'working' && now - s.lastEventAt > STALE_AFTER_MS) {
      sessions[s.id] = { ...s, status: 'stale' };
      changed = true;
    } else if (s.pid === undefined && s.status !== 'failed' && now - s.lastEventAt > STALE_AFTER_MS) {
      sessions[s.id] = { ...s, status: 'stale', pending: undefined };
      changed = true;
    }
  }
  return changed ? { ...state, sessions } : state;
}

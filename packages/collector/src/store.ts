import * as fs from 'node:fs';
import {
  EMPTY_STATE,
  applyLiveness,
  basename,
  cleanStoredTitle,
  hideSession, unhideSession,
  parseEnvelope,
  reduce,
  type Envelope,
  type TowerState,
  type Session,
  type Usage,
} from '@agent-tower/shared';

const PERSIST_DEBOUNCE_MS = 500;

/** Titles saved by older versions may still hold markup tags: clean them on load (new objects, input untouched). */
function repairSession(session: Session): Session {
  const project = typeof session.cwd === 'string' && session.cwd ? basename(session.cwd) : session.project;
  const title = typeof session.title === 'string' ? cleanStoredTitle(session.title) : session.title;
  const untitledPath = session.titled === false && title === session.project;
  return { ...session, project, title: untitledPath ? project : title };
}

function repairSessions(sessions: Record<string, Session>): Record<string, Session> {
  return Object.fromEntries(Object.entries(sessions).map(([id, s]) => [id, repairSession(s)]));
}
const PRIVATE_FILE_MODE = 0o600;

export type Listener = (state: TowerState, changed: readonly string[]) => void;
/** Sees every hook event with the session before and after it (daily stats, transcript usage). */
export type EventObserver = (envelope: Envelope, before: Session | undefined, after: Session) => void;

/** Holds the Agent Tower state, persists it to state.json, and notifies listeners. */
export class Store {
  private state: TowerState = EMPTY_STATE;
  private readonly listeners = new Set<Listener>();
  private readonly observers = new Set<EventObserver>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly stateFile: string) {}


  load(): void {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const sessions = (raw as { sessions?: Record<string, Session> }).sessions;
      if (sessions && typeof sessions === 'object') {
        this.state = { sessions: repairSessions(sessions), events: (raw as TowerState).events ?? {} };
      }
    } catch {
      /* first run or unreadable: start empty */
    }
  }

  get snapshot(): TowerState {
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  observe(observer: EventObserver): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  ingest(envelope: Envelope): void {
    const id = envelope.payload.session_id;
    const before = this.state.sessions[id];
    this.commit(reduce(this.state, envelope), [id]);
    const after = this.state.sessions[id];
    if (!after) return;
    for (const observer of this.observers) {
      try { observer(envelope, before, after); } catch (error) { process.stderr.write(`event observer failed: ${String(error)}\n`); }
    }
  }

  /** Token usage read from the transcript; returns the previous value (for the daily totals). */
  setUsage(id: string, usage: Usage): Usage | undefined {
    const session = this.state.sessions[id];
    if (!session) return undefined;
    const previous = session.usage;
    this.commit({ ...this.state, sessions: { ...this.state.sessions, [id]: { ...session, usage } } }, [id]);
    return previous;
  }

  ingestRaw(raw: unknown): boolean {
    const envelope = parseEnvelope(raw);
    if (!envelope) return false;
    this.ingest(envelope);
    return true;
  }

  hide(id: string): boolean {
    if (!this.state.sessions[id]) return false;
    this.commit(hideSession(this.state, id), [id]);
    return true;
  }

  unhide(id: string): boolean {
    if (!this.state.sessions[id]) return false;
    this.commit(unhideSession(this.state, id), [id]);
    return true;
  }

  sweep(now: number, isAlive: (pid: number) => boolean): void {
    const next = applyLiveness(this.state, now, isAlive);
    if (next === this.state) return;
    const changed = Object.keys(next.sessions).filter((id) => next.sessions[id] !== this.state.sessions[id]);
    this.commit(next, changed);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: PRIVATE_FILE_MODE });
    fs.renameSync(tmp, this.stateFile);
  }

  private commit(next: TowerState, changed: readonly string[]): void {
    this.state = next;
    for (const listener of this.listeners) listener(next, changed);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        try {
          this.flush();
        } catch (error) {
          process.stderr.write(`state persist failed: ${String(error)}\n`);
        }
      }, PERSIST_DEBOUNCE_MS);
    }
  }
}

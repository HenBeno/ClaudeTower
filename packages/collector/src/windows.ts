import * as crypto from 'node:crypto';
import { WINDOW_ID_PATTERN } from '@agent-tower/shared';

const WINDOW_TTL_MS = 45_000;
const MAX_FOLDERS = 20;
const MAX_TERMINALS = 50;
const MAX_TEXT = 500;

export interface TerminalInfo {
  name: string;
  pid: number;
}

export interface WindowInfo {
  windowId: string;
  folders: string[];
  terminals: TerminalInfo[];
  seenAt: number;
}

export interface FocusCommand {
  id: string;
  type: 'focus';
  claudePid?: number;
  cwd?: string;
}

type Sender = (command: FocusCommand) => void;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function isAbsoluteFolder(folder: string): boolean {
  return folder.startsWith('/') || /^[A-Za-z]:[\\/]/.test(folder) || folder.startsWith('\\\\') || folder.startsWith('//');
}

function looksWindows(value: string): boolean {
  return value.includes('\\') || /^[A-Za-z]:/.test(value) || value.startsWith('\\\\');
}

/** Comparable folder key: Windows ignores slash style and case. */
function matchKey(value: string, windows: boolean): string {
  const unified = windows ? value.replace(/\\/g, '/').toLowerCase() : value;
  const trimmed = unified.replace(/\/+$/, '');
  return trimmed || unified;
}

/** Validates a VS Code window registration. Returns undefined when malformed. */
export function parseRegistration(raw: unknown): Omit<WindowInfo, 'seenAt'> | undefined {
  if (!isRecord(raw) || typeof raw.windowId !== 'string' || !WINDOW_ID_PATTERN.test(raw.windowId)) return undefined;
  const folders = Array.isArray(raw.folders)
    ? raw.folders.filter((f): f is string => typeof f === 'string' && isAbsoluteFolder(f) && f.length <= MAX_TEXT).slice(0, MAX_FOLDERS)
    : [];
  const terminals = Array.isArray(raw.terminals)
    ? raw.terminals
        .filter((t): t is { name: string; pid: number } => isRecord(t) && typeof t.name === 'string' && Number.isInteger(t.pid) && (t.pid as number) > 1)
        .slice(0, MAX_TERMINALS)
        .map((t) => ({ name: t.name.slice(0, 100), pid: t.pid }))
    : [];
  return { windowId: raw.windowId, folders, terminals };
}

/** True when `cwd` is the folder or inside it. */
export function folderContains(folder: string, cwd: string): boolean {
  const windows = looksWindows(folder) || looksWindows(cwd);
  const base = matchKey(folder, windows);
  const target = matchKey(cwd, windows);
  return target === base || target.startsWith(`${base}/`);
}

/** Tracks open VS Code windows (registered by the extension) and routes commands to them. */
export class WindowRegistry {
  private readonly windows = new Map<string, WindowInfo>();
  private readonly senders = new Map<string, Set<Sender>>();
  private readonly pendingAcks = new Map<string, (ok: boolean) => void>();

  register(info: Omit<WindowInfo, 'seenAt'>, now: number): void {
    this.windows.set(info.windowId, { ...info, seenAt: now });
  }

  unregister(windowId: string): void {
    this.windows.delete(windowId);
  }

  get(windowId: string, now: number): WindowInfo | undefined {
    const info = this.windows.get(windowId);
    return info && now - info.seenAt <= WINDOW_TTL_MS ? info : undefined;
  }

  list(now: number): WindowInfo[] {
    return [...this.windows.values()].filter((w) => now - w.seenAt <= WINDOW_TTL_MS);
  }

  subscribe(windowId: string, send: Sender): () => void {
    const set = this.senders.get(windowId) ?? new Set<Sender>();
    set.add(send);
    this.senders.set(windowId, set);
    return () => set.delete(send);
  }

  hasSubscriber(windowId: string): boolean {
    return (this.senders.get(windowId)?.size ?? 0) > 0;
  }

  /** Sends a focus command and resolves with the extension's ack (false on timeout or no listener). */
  dispatchFocus(windowId: string, args: { claudePid?: number; cwd?: string }, timeoutMs: number): Promise<boolean> {
    const targets = this.senders.get(windowId);
    if (!targets || targets.size === 0) return Promise.resolve(false);
    const command: FocusCommand = { id: crypto.randomUUID(), type: 'focus', ...args };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(command.id);
        resolve(false);
      }, timeoutMs);
      this.pendingAcks.set(command.id, (ok) => {
        clearTimeout(timer);
        this.pendingAcks.delete(command.id);
        resolve(ok);
      });
      for (const send of targets) send(command);
    });
  }

  ack(commandId: string, ok: boolean): boolean {
    const resolve = this.pendingAcks.get(commandId);
    if (!resolve) return false;
    resolve(ok);
    return true;
  }
}

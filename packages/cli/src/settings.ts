/** Pure helpers that add/remove Agent Tower hooks in a Claude Code settings object. */
import { hookCommand, type HookCommand } from './hook-command';

export type Settings = Record<string, unknown>;
type HandlerGroup = { matcher?: unknown; hooks?: unknown[] } & Record<string, unknown>;

/** Claude Code hook events the collector records. */
export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'PermissionDenied',
  'Notification',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SubagentStart',
  'SubagentStop',
  'TaskCreated',
  'TaskCompleted',
  'SessionEnd',
] as const;

export const HOOK_MARKER = 'agent-tower-hook.js';
/** The one blocking hook: waits (bounded) for an answer from the widget. See packages/hook/src/agent-tower-permission-hook.ts. */
export const PERMISSION_HOOK_MARKER = 'agent-tower-permission-hook.js';
/** Must exceed the hook's own 60s wait so Claude Code never kills it mid-decision. */
const PERMISSION_TIMEOUT_SECONDS = 70;
const HOOK_TIMEOUT_SECONDS = 5;

/** Absolute node path + absolute hook path (POSIX): /bin/sh does not inherit nvm/homebrew PATH. */
export function buildCommand(nodePath: string, hookPath: string): string {
  return hookCommand({ exe: nodePath, runAsNode: false }, hookPath, 'darwin').command;
}

function asCommand(value: string | HookCommand): HookCommand {
  return typeof value === 'string' ? { command: value } : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isOurHandler(handler: unknown): boolean {
  return isRecord(handler) && typeof handler.command === 'string' && (handler.command.includes(HOOK_MARKER) || handler.command.includes(PERMISSION_HOOK_MARKER));
}

function groupsOf(settings: Settings, event: string): HandlerGroup[] {
  const hooks = settings.hooks;
  const groups = isRecord(hooks) ? hooks[event] : undefined;
  return Array.isArray(groups) ? (groups as HandlerGroup[]) : [];
}

export function removeHooks(settings: Settings): Settings {
  const hooks = settings.hooks;
  if (!isRecord(hooks)) return settings;
  let changed = false;
  const nextHooks: Record<string, unknown> = {};
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      nextHooks[event] = value;
      continue;
    }
    const groups: unknown[] = [];
    for (const group of value as HandlerGroup[]) {
      const handlers = isRecord(group) && Array.isArray(group.hooks) ? group.hooks : undefined;
      const kept = handlers?.filter((h) => !isOurHandler(h));
      if (!handlers || !kept || kept.length === handlers.length) {
        groups.push(group);
        continue;
      }
      changed = true;
      if (kept.length > 0) groups.push({ ...group, hooks: kept });
    }
    if (groups.length > 0) nextHooks[event] = groups;
    else if (value.length > 0) changed = true;
    else nextHooks[event] = value;
  }
  if (!changed) return settings;
  const { hooks: _removed, ...rest } = settings;
  return Object.keys(nextHooks).length > 0 ? { ...rest, hooks: nextHooks } : rest;
}

/** Adds our handler for every event, keeping every existing hook untouched. Idempotent. */
export function addHooks(settings: Settings, board: string | HookCommand, permission?: string | HookCommand): Settings {
  const clean = removeHooks(settings);
  const existing = isRecord(clean.hooks) ? clean.hooks : {};
  const handler = { type: 'command', ...asCommand(board), async: true, timeout: HOOK_TIMEOUT_SECONDS };
  const permissionCommand = permission === undefined ? undefined : asCommand(permission);
  const nextHooks: Record<string, unknown> = { ...existing };
  for (const event of HOOK_EVENTS) {
    const extra = event === 'PermissionRequest' && permissionCommand
      ? [{ hooks: [{ type: 'command', ...permissionCommand, timeout: PERMISSION_TIMEOUT_SECONDS }] }]
      : [];
    nextHooks[event] = [...groupsOf(clean, event), { hooks: [handler] }, ...extra];
  }
  return { ...clean, hooks: nextHooks };
}

/** Which events currently have our handler (used by doctor). */
export function installedEvents(settings: Settings): { event: string; command: string }[] {
  const found: { event: string; command: string }[] = [];
  for (const event of HOOK_EVENTS) {
    for (const group of groupsOf(settings, event)) {
      for (const handler of Array.isArray(group.hooks) ? group.hooks : []) {
        if (isOurHandler(handler) && (handler as { command: string }).command.includes(HOOK_MARKER)) found.push({ event, command: (handler as { command: string }).command });
      }
    }
  }
  return found;
}

/** True when the blocking permission hook is registered for PermissionRequest. */
export function permissionHookInstalled(settings: Settings): boolean {
  return groupsOf(settings, 'PermissionRequest').some((group) =>
    (Array.isArray(group.hooks) ? group.hooks : []).some(
      (h) => isRecord(h) && typeof h.command === 'string' && h.command.includes(PERMISSION_HOOK_MARKER),
    ),
  );
}

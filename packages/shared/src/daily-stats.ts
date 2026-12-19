import { commandLabel, shortToolName } from './command-label';
import { waitOutcome } from './reducer';
import { asRecord } from './text';
import type { Envelope, Session, Usage } from './types';

// Daily summary: sessions, time Claude waited for you, approvals, denials, top approved commands.
// Pure functions; the collector persists the result to stats.json (mode 600) next to state.json.

export interface DayStats {
  sessions: number;
  approvals: number;
  denied: number;
  waitedMs: number;
  /** Short labels only ("git push", "Edit"), never a full command. */
  commands: Record<string, number>;
  tokens: number;
  costUsd: number;
}

export interface DailyStats {
  days: Record<string, DayStats>;
}

export const KEEP_DAYS = 30;
const MAX_COMMANDS_PER_DAY = 40;
const LABEL_MAX = 30;
export const EMPTY_STATS: DailyStats = { days: {} };
const EMPTY_DAY: DayStats = { sessions: 0, approvals: 0, denied: 0, waitedMs: 0, commands: {}, tokens: 0, costUsd: 0 };

/** "2026-12-17" in the collector's local time zone. */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export { commandLabel, shortToolName };

function topCommands(commands: Record<string, number>): Record<string, number> {
  const entries = Object.entries(commands);
  if (entries.length <= MAX_COMMANDS_PER_DAY) return commands;
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, MAX_COMMANDS_PER_DAY));
}

function prune(days: Record<string, DayStats>): Record<string, DayStats> {
  const keys = Object.keys(days).sort();
  return keys.length <= KEEP_DAYS ? days : Object.fromEntries(keys.slice(-KEEP_DAYS).map((k) => [k, days[k]!]));
}

function updateDay(stats: DailyStats, key: string, change: (day: DayStats) => DayStats): DailyStats {
  const day = stats.days[key] ?? EMPTY_DAY;
  const next = change(day);
  return next === day ? stats : { days: prune({ ...stats.days, [key]: next }) };
}

/** Folds one hook event (the session before and after it) into the day it happened. */
export function recordEvent(stats: DailyStats, before: Session | undefined, after: Session, env: Envelope): DailyStats {
  const isNew = before === undefined;
  const outcome = before ? waitOutcome(before, after, env.payload.hook_event_name) : undefined;
  if (!isNew && !outcome) return stats;
  return updateDay(stats, dayKey(env.at), (day) => {
    // The reducer already capped this wait; reuse its number so the board and the summary agree.
    const waited = Math.max(0, (after.counts?.waitedMs ?? 0) - (before?.counts?.waitedMs ?? 0));
    const label = outcome === 'approved' ? commandLabel(env.payload.tool_name, env.payload.tool_input) : undefined;
    return {
      ...day,
      sessions: day.sessions + (isNew ? 1 : 0),
      approvals: day.approvals + (outcome === 'approved' ? 1 : 0),
      denied: day.denied + (outcome === 'denied' ? 1 : 0),
      waitedMs: day.waitedMs + waited,
      commands: label ? topCommands({ ...day.commands, [label]: (day.commands[label] ?? 0) + 1 }) : day.commands,
    };
  });
}

/** Adds the growth in a session's token usage to the day it was read. */
export function recordUsage(stats: DailyStats, previous: Usage | undefined, next: Usage, at: number): DailyStats {
  const tokens = (u: Usage | undefined): number => (u ? u.input + u.output + u.cacheWrite + u.cacheRead : 0);
  const addTokens = Math.max(0, tokens(next) - tokens(previous));
  const addCost = Math.max(0, (next.costUsd ?? 0) - (previous?.costUsd ?? 0));
  if (addTokens === 0 && addCost === 0) return stats;
  return updateDay(stats, dayKey(at), (day) => ({ ...day, tokens: day.tokens + addTokens, costUsd: day.costUsd + addCost }));
}

/** Validates stats.json from disk (it is our own file, but may be from an older version or damaged). */
export function parseStats(raw: unknown): DailyStats {
  const days = asRecord(asRecord(raw).days);
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const out: Record<string, DayStats> = {};
  for (const [key, value] of Object.entries(days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
    const d = asRecord(value);
    const commands: Record<string, number> = {};
    for (const [k, v] of Object.entries(asRecord(d.commands))) {
      if (k.length > LABEL_MAX || n(v) === 0) continue;
      const label = shortToolName(k); // older files kept full MCP names
      commands[label] = (commands[label] ?? 0) + n(v);
    }
    out[key] = { sessions: n(d.sessions), approvals: n(d.approvals), denied: n(d.denied), waitedMs: n(d.waitedMs), commands, tokens: n(d.tokens), costUsd: n(d.costUsd) };
  }
  return { days: prune(out) };
}

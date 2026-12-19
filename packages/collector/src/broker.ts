import * as crypto from 'node:crypto';
import type { ApprovalRequest, CommandInfo, Decision, DiffPreview, Question, RequestKind, RequestStatus } from '@agent-tower/shared';

const KEEP_RESOLVED = 20;
const MAX_SUMMARY = 200;
const MAX_DETAIL = 1000;
const EXPIRY_GRACE_MS = 5000;
const TURN_ENDED = new Set(['Stop', 'StopFailure', 'Interrupt', 'SessionEnd', 'UserPromptSubmit']);
const TOOL_DONE = new Set(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied']);
const MAX_ANSWER_CHARS = 500;
const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;

export interface NewRequest {
  sessionId: string;
  kind: RequestKind;
  toolName: string;
  summary: string;
  questions?: Question[];
  detail?: string;
  risk?: { reason: string };
  expiresAt?: number;
  command?: CommandInfo;
  diff?: DiffPreview;
}

export type DecideResult =
  | { ok: true; request: ApprovalRequest }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'already_handled'; status: RequestStatus }
  | { ok: false; reason: 'invalid'; message: string };

type Waiter = (request: ApprovalRequest, decision: Decision | undefined) => void;

/**
 * Holds approval requests from runner sessions. The first decision wins; every later one is
 * rejected as "already handled" (the HTTP layer maps that to 409), so a double click or a
 * stale button can never act twice or on the wrong request.
 */
export class RequestBroker {
  private readonly requests = new Map<string, ApprovalRequest>();
  private readonly decisions = new Map<string, Decision>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly listeners = new Set<() => void>();

  create(input: NewRequest, now: number): ApprovalRequest {
    const request: ApprovalRequest = {
      id: crypto.randomUUID(),
      sessionId: input.sessionId,
      kind: input.kind,
      toolName: input.toolName,
      summary: input.summary.slice(0, MAX_SUMMARY),
      ...(input.questions ? { questions: input.questions } : {}),
      ...(input.detail ? { detail: input.detail.slice(0, MAX_DETAIL) } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.command ? { command: input.command } : {}),
      ...(input.diff ? { diff: input.diff } : {}),
      status: 'pending',
      createdAt: now,
    };
    this.requests.set(request.id, request);
    this.changed();
    return request;
  }

  get(id: string): ApprovalRequest | undefined {
    return this.requests.get(id);
  }

  decisionFor(id: string): Decision | undefined {
    return this.decisions.get(id);
  }

  /** Pending requests plus the most recent resolved ones (so the UI can say "already handled"). */
  list(): ApprovalRequest[] {
    const all = [...this.requests.values()];
    const pending = all.filter((r) => r.status === 'pending');
    const resolved = all.filter((r) => r.status !== 'pending').sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0)).slice(0, KEEP_RESOLVED);
    return [...pending, ...resolved].sort((a, b) => a.createdAt - b.createdAt);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  decide(id: string, decision: Decision, now: number): DecideResult {
    const request = this.requests.get(id);
    if (!request) return { ok: false, reason: 'not_found' };
    if (request.status !== 'pending') return { ok: false, reason: 'already_handled', status: request.status };
    const invalid = this.validate(request, decision);
    if (invalid) return { ok: false, reason: 'invalid', message: invalid };
    const status: RequestStatus = decision.behavior === 'allow' ? 'allowed' : decision.behavior === 'deny' ? 'denied' : 'answered';
    return this.settle(request, status, decision, now);
  }

  /** The runner aborted (or its process died): the request can no longer be decided. */
  cancel(id: string, now: number): DecideResult {
    const request = this.requests.get(id);
    if (!request) return { ok: false, reason: 'not_found' };
    if (request.status !== 'pending') return { ok: false, reason: 'already_handled', status: request.status };
    return this.settle(request, 'cancelled', undefined, now);
  }

  cancelSession(sessionId: string, now: number): void {
    for (const r of this.requests.values()) if (r.sessionId === sessionId && r.status === 'pending') this.cancel(r.id, now);
  }

  /**
   * The session moved on, so whatever it left pending was answered somewhere else (usually in Claude Code itself).
   * A finished tool clears only that tool's requests; the end of a turn clears all of them. PreToolUse never does:
   * hook events can arrive out of order, and it comes before the request.
   */
  cancelAnswered(sessionId: string, hookEvent: string, toolName: string | undefined, eventAt: number, now: number): void {
    for (const r of [...this.requests.values()]) {
      if (r.sessionId !== sessionId || r.status !== 'pending') continue;
      const turnOver = TURN_ENDED.has(hookEvent);
      const toolDone = TOOL_DONE.has(hookEvent) && toolName !== undefined && r.toolName === toolName && r.createdAt <= eventAt;
      if (turnOver || toolDone) this.cancel(r.id, now);
    }
  }

  /** Cancels pending requests whose deadline (plus a little grace) has passed: their hook is gone. */
  expireOverdue(now: number): void {
    for (const r of [...this.requests.values()]) {
      if (r.status === 'pending' && r.expiresAt !== undefined && r.expiresAt + EXPIRY_GRACE_MS <= now) this.cancel(r.id, now);
    }
  }

  /** Runs expireOverdue on a timer that never keeps the process alive. Returns a stop function. */
  startExpiry(intervalMs: number): () => void {
    const timer = setInterval(() => this.expireOverdue(Date.now()), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Resolves when the request leaves "pending" or after `timeoutMs` (then the request is still pending). */
  wait(id: string, timeoutMs: number): Promise<{ request: ApprovalRequest; decision?: Decision } | undefined> {
    const request = this.requests.get(id);
    if (!request) return Promise.resolve(undefined);
    if (request.status !== 'pending') return Promise.resolve({ request, decision: this.decisions.get(id) });
    return new Promise((resolve) => {
      const set = this.waiters.get(id) ?? new Set<Waiter>();
      this.waiters.set(id, set);
      const waiter: Waiter = (r, d) => {
        clearTimeout(timer);
        set.delete(waiter);
        resolve({ request: r, ...(d ? { decision: d } : {}) });
      };
      const timer = setTimeout(() => {
        set.delete(waiter);
        resolve({ request: this.requests.get(id) ?? request });
      }, timeoutMs);
      set.add(waiter);
    });
  }

  private settle(request: ApprovalRequest, status: RequestStatus, decision: Decision | undefined, now: number): DecideResult {
    const next: ApprovalRequest = { ...request, status, decidedAt: now };
    this.requests.set(request.id, next);
    if (decision) this.decisions.set(request.id, decision);
    for (const waiter of [...(this.waiters.get(request.id) ?? [])]) waiter(next, decision);
    this.changed();
    return { ok: true, request: next };
  }

  private validate(request: ApprovalRequest, decision: Decision): string | undefined {
    if (request.kind === 'permission') return decision.behavior === 'answer' ? 'this request needs allow or deny' : undefined;
    if (decision.behavior === 'allow') return 'a question needs an answer or deny';
    if (decision.behavior === 'deny') return undefined;
    const known = new Set((request.questions ?? []).map((q) => q.question));
    for (const [question, answer] of Object.entries(decision.answers)) {
      if (!known.has(question)) return 'answer for an unknown question';
      const values = Array.isArray(answer) ? answer : [answer];
      if (values.some((v) => typeof v !== 'string' || v.length > MAX_ANSWER_CHARS)) return 'invalid answer';
    }
    return Object.keys(decision.answers).length === known.size ? undefined : 'every question needs an answer';
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates the questions Claude asked (AskUserQuestion input) before storing them. */
export function parseQuestions(raw: unknown): Question[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_QUESTIONS) return undefined;
  const out: Question[] = [];
  for (const q of raw) {
    if (!isRecord(q) || typeof q.question !== 'string' || !Array.isArray(q.options) || q.options.length > MAX_OPTIONS) return undefined;
    const options = q.options.filter(isRecord).filter((o) => typeof o.label === 'string').map((o) => ({
      label: String(o.label).slice(0, 120),
      ...(typeof o.description === 'string' ? { description: o.description.slice(0, 240) } : {}),
    }));
    out.push({ question: q.question.slice(0, 400), ...(typeof q.header === 'string' ? { header: q.header.slice(0, 24) } : {}), options, multiSelect: q.multiSelect === true });
  }
  return out;
}

export function parseDecision(raw: unknown): Decision | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.behavior === 'allow') return { behavior: 'allow' };
  if (raw.behavior === 'deny') return { behavior: 'deny', ...(typeof raw.message === 'string' ? { message: raw.message.slice(0, 500) } : {}) };
  if (raw.behavior === 'answer' && isRecord(raw.answers)) {
    const answers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(raw.answers)) {
      if (typeof v === 'string') answers[k] = v;
      else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) answers[k] = v as string[];
      else return undefined;
    }
    return { behavior: 'answer', answers };
  }
  return undefined;
}

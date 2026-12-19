import type * as http from 'node:http';
import { assessRisk, classifyCommand, describeTool, diffPreview } from '@agent-tower/shared';
import { parseDecision, parseQuestions, type RequestBroker } from './broker';
import { isOpenableFolder } from './focus';
import { readJson, sendJson } from './http-util';
import type { RunManager } from './runs';

const MAX_WAIT_SECONDS = 30;
const MAX_SUMMARY_CHARS = 300;
const MAX_TTL_MS = 10 * 60 * 1000;
const MAX_MESSAGE_CHARS = 4000;

export interface RequestDeps {
  broker: RequestBroker;
  runs: RunManager;
}

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  route: string;
  query: URLSearchParams;
  method: string;
  deps: RequestDeps;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function createRequest({ req, res, deps }: Ctx): Promise<void> {
  const body = await readJson(req);
  if (!body.ok || !isRecord(body.value)) return sendJson(res, body.ok ? 400 : body.status, { error: 'bad body' });
  const v = body.value;
  if (typeof v.sessionId !== 'string' || typeof v.toolName !== 'string') {
    return sendJson(res, 400, { error: 'sessionId and toolName are required' });
  }
  // Hooks send the raw tool input; we derive the short summary (and the questions) here, and never store the input.
  const toolInput = isRecord(v.toolInput) ? v.toolInput : undefined;
  // Prefer the short tool description whenever the input is present, so a summary cannot smuggle a full command.
  // AskUserQuestion keeps the caller's short prompt: describeTool has no question-specific line.
  const summary = v.toolName === 'AskUserQuestion' && typeof v.summary === 'string'
    ? v.summary
    : toolInput ? describeTool(v.toolName, toolInput) : typeof v.summary === 'string' ? v.summary : undefined;
  if (summary === undefined) return sendJson(res, 400, { error: 'summary or toolInput is required' });
  const rawQuestions = v.questions ?? (v.toolName === 'AskUserQuestion' ? toolInput?.questions : undefined);
  const questions = rawQuestions === undefined ? undefined : parseQuestions(rawQuestions);
  if (rawQuestions !== undefined && !questions) return sendJson(res, 400, { error: 'invalid questions' });
  const now = Date.now();
  const ttlMs = typeof v.ttlMs === 'number' && v.ttlMs > 0 ? Math.min(v.ttlMs, MAX_TTL_MS) : undefined;
  const command = v.toolName === 'Bash' && typeof toolInput?.command === 'string' ? toolInput.command : undefined;
  const risk = assessRisk(v.toolName, toolInput);
  const classified = toolInput === undefined ? undefined : classifyCommand(v.toolName, toolInput);
  const commandInfo = classified && risk ? { ...classified, tone: 'danger' as const } : classified;
  const diff = toolInput === undefined ? undefined : diffPreview(v.toolName, toolInput);
  const request = deps.broker.create(
    { ...(ttlMs ? { expiresAt: now + ttlMs } : {}), ...(command ? { detail: command } : {}), ...(risk ? { risk } : {}), ...(commandInfo ? { command: commandInfo } : {}), ...(diff ? { diff } : {}), sessionId: v.sessionId.slice(0, 200), kind: questions ? 'question' : 'permission', toolName: v.toolName.slice(0, 200), summary: summary.slice(0, MAX_SUMMARY_CHARS), ...(questions ? { questions } : {}) },
    now,
  );
  sendJson(res, 201, { id: request.id });
}

async function requestRoute(ctx: Ctx): Promise<boolean> {
  const { req, res, route, query, method, deps } = ctx;
  if (method === 'POST' && route === '/requests') return await createRequest(ctx), true;
  if (method === 'GET' && route === '/requests') return sendJson(res, 200, { requests: deps.broker.list() }), true;
  const match = /^\/requests\/([^/]+)(?:\/(decision|cancel))?$/.exec(route);
  if (!match) return false;
  const id = decodeURIComponent(match[1] ?? '');

  if (method === 'GET' && !match[2]) {
    const waitSeconds = Math.min(Math.max(Number(query.get('wait')) || 0, 0), MAX_WAIT_SECONDS);
    // The permission hook is the only waiter. If Claude Code ends that hook, the socket drops
    // and the card must leave the board even when Windows kills the process without a signal handler.
    if (waitSeconds > 0) {
      res.on('close', () => {
        if (!res.writableEnded) deps.broker.cancel(id, Date.now());
      });
    }
    const result = await deps.broker.wait(id, waitSeconds * 1000);
    if (!result) return sendJson(res, 404, { error: 'unknown request' }), true;
    if (!res.writableEnded && !req.destroyed) sendJson(res, 200, { status: result.request.status, ...(result.decision ? { decision: result.decision } : {}) });
    return true;
  }
  if (method === 'POST' && match[2] === 'cancel') {
    const result = deps.broker.cancel(id, Date.now());
    return sendJson(res, result.ok ? 200 : result.reason === 'not_found' ? 404 : 409, result.ok ? { ok: true } : result), true;
  }
  if (method === 'POST' && match[2] === 'decision') {
    const body = await readJson(req);
    const decision = body.ok ? parseDecision(body.value) : undefined;
    if (!decision) return sendJson(res, 400, { error: 'invalid decision' }), true;
    const result = deps.broker.decide(id, decision, Date.now());
    if (result.ok) return sendJson(res, 200, { ok: true, status: result.request.status }), true;
    if (result.reason === 'not_found') return sendJson(res, 404, { error: 'unknown request' }), true;
    if (result.reason === 'already_handled') return sendJson(res, 409, { error: 'already_handled', status: result.status }), true;
    return sendJson(res, 400, { error: result.message }), true;
  }
  return false;
}

async function startRun({ req, res, deps }: Ctx): Promise<void> {
  const body = await readJson(req);
  const v = body.ok && isRecord(body.value) ? body.value : undefined;
  if (!v || typeof v.prompt !== 'string' || !v.prompt.trim() || typeof v.cwd !== 'string') return sendJson(res, 400, { error: 'prompt and cwd are required' });
  if (!isOpenableFolder(v.cwd)) return sendJson(res, 400, { error: 'folder does not exist' });
  try {
    sendJson(res, 201, { run: deps.runs.start(v.cwd, v.prompt.trim(), Date.now()) });
  } catch (error) {
    sendJson(res, 400, { error: (error as Error).message });
  }
}

async function postMessage({ req, res, deps }: Ctx, id: string): Promise<void> {
  const body = await readJson(req);
  const text = body.ok && isRecord(body.value) && typeof body.value.text === 'string' ? body.value.text.trim() : '';
  if (!text || text.length > MAX_MESSAGE_CHARS) return sendJson(res, 400, { error: 'text is required (max 4000 characters)' });
  const result = deps.runs.post(id, text);
  if (result === 'not_found') return sendJson(res, 404, { error: 'unknown run' });
  sendJson(res, result === 'ok' ? 200 : 409, result === 'ok' ? { ok: true } : { error: 'run has ended' });
}

async function runRoute(ctx: Ctx): Promise<boolean> {
  const { req, res, route, query, method, deps } = ctx;
  if (method === 'POST' && route === '/runs') return await startRun(ctx), true;
  if (method === 'GET' && route === '/runs') return sendJson(res, 200, { runs: deps.runs.list() }), true;
  const match = /^\/runs\/([^/]+)\/(stop|report|message|messages)$/.exec(route);
  if (!match) return false;
  const id = decodeURIComponent(match[1] ?? '');
  if (method === 'GET' && match[2] === 'messages') {
    if (!deps.runs.list().some((r) => r.id === id)) return sendJson(res, 404, { error: 'unknown run' }), true;
    const waitSeconds = Math.min(Math.max(Number(query.get('wait')) || 0, 0), MAX_WAIT_SECONDS);
    const messages = await deps.runs.take(id, waitSeconds * 1000);
    if (!req.destroyed) sendJson(res, 200, { messages });
    return true;
  }
  if (method !== 'POST') return false;
  if (match[2] === 'message') return await postMessage(ctx, id), true;
  if (match[2] === 'stop') return sendJson(res, deps.runs.stop(id) ? 200 : 404, { ok: true }), true;
  const body = await readJson(req);
  const v = body.ok && isRecord(body.value) ? body.value : {};
  const status = ['running', 'idle', 'finished', 'failed'].includes(String(v.status)) ? (v.status as 'running' | 'idle' | 'finished' | 'failed') : undefined;
  const run = deps.runs.report(id, {
    ...(typeof v.sessionId === 'string' ? { sessionId: v.sessionId.slice(0, 200) } : {}),
    ...(status ? { status } : {}),
    ...(typeof v.error === 'string' ? { error: v.error.slice(0, 300) } : {}),
  });
  return sendJson(res, run ? 200 : 404, { ok: Boolean(run) }), true;
}

/** Phase 3 routes: approval requests and widget-started runs. Returns true when handled. */
export async function handleRequestRoutes(ctx: Ctx): Promise<boolean> {
  return (await requestRoute(ctx)) || (await runRoute(ctx));
}

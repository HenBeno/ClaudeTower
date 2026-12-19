import { diagnose } from './diagnostics';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { EMPTY_STATS, type TowerState } from '@agent-tower/shared';
import type { CollectorConfig } from './config';
import { RequestBroker } from './broker';
import { handleDesktopRoutes, type DesktopDeps } from './desktop-routes';
import { handleRequestRoutes, type RequestDeps } from './request-routes';
import { RunManager, type RunSpawner } from './runs';
import { systemOpener } from './focus';
import { readBody, sendJson } from './http-util';
import { healthNonce, healthProof } from './identity';
import type { StatsStore } from './stats-store';
import type { Store } from './store';
import { WindowRegistry } from './windows';

const SSE_KEEPALIVE_MS = 15_000;
const LOOPBACK = '127.0.0.1';
const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export type ServerDeps = DesktopDeps & RequestDeps & { stats?: StatsStore };

const idleSpawner: RunSpawner = { start: (_run, onExit) => (queueMicrotask(() => onExit(null)), { stop: () => undefined }) };

/** A hook event shows the session went on: clear approval requests that were answered in Claude Code itself. */
function releaseAnsweredRequests(broker: RequestBroker, raw: unknown): void {
  const event = raw as { at?: unknown; payload?: { session_id?: unknown; hook_event_name?: unknown; tool_name?: unknown } };
  const p = event?.payload;
  if (typeof p?.session_id !== 'string' || typeof p.hook_event_name !== 'string') return;
  const at = typeof event.at === 'number' ? event.at : Date.now();
  broker.cancelAnswered(p.session_id, p.hook_event_name, typeof p.tool_name === 'string' ? p.tool_name : undefined, at, Date.now());
}

export function defaultDeps(config: CollectorConfig): ServerDeps {
  const broker = new RequestBroker();
  return { windows: new WindowRegistry(), opener: systemOpener, broker, runs: new RunManager(config.spawner ?? idleSpawner, (run) => run.sessionId && broker.cancelSession(run.sessionId, Date.now())) };
}

export function sessionList(state: TowerState): unknown[] {
  return Object.values(state.sessions);
}

export function createServer(
  config: CollectorConfig,
  store: Store,
  deps: ServerDeps = defaultDeps(config),
): http.Server {
  const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);

  const serveStatic = (urlPath: string, res: http.ServerResponse): void => {
    const rel = urlPath === '/ui' || urlPath === '/ui/' ? 'index.html' : urlPath.replace(/^\/ui\//, '');
    const file = path.resolve(config.webDir, rel);
    if (!file.startsWith(path.resolve(config.webDir) + path.sep)) return void sendJson(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) return void sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    });
  };

  const openStream = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    const push = (): void => {
      const snapshot = { sessions: sessionList(store.snapshot), requests: deps.broker.list(), runs: deps.runs.list(), at: Date.now() };
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    };
    push();
    const unsubscribers = [store.subscribe(push), deps.broker.subscribe(push), deps.runs.subscribe(push)];
    const unsubscribe = (): void => unsubscribers.forEach((u) => u());
    const keepalive = setInterval(() => res.write(': ping\n\n'), SSE_KEEPALIVE_MS);
    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  };

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!allowedHosts.has(req.headers.host ?? '')) return sendJson(res, 403, { error: 'bad host' });
    const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
    const route = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && route === '/health') {
      const rawNonce = url.searchParams.get('nonce');
      if (rawNonce === null) return sendJson(res, 200, { ok: true });
      const nonce = healthNonce(rawNonce);
      if (!nonce) return sendJson(res, 400, { error: 'bad nonce' });
      return sendJson(res, 200, { ok: true, proof: healthProof(config.token, nonce) });
    }
    if (method === 'GET' && (route === '/ui' || route.startsWith('/ui/'))) return serveStatic(route, res);

    const header = req.headers['x-agent-tower-token'];
    if (!tokenMatches(Array.isArray(header) ? header[0] : header, config.token)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }

    if (method === 'POST' && route === '/events') {
      const body = await readBody(req);
      if (body === undefined) return sendJson(res, 413, { error: 'too large' });
      try {
        const raw: unknown = JSON.parse(body);
        if (!store.ingestRaw(raw)) return sendJson(res, 400, { error: 'invalid event' });
        releaseAnsweredRequests(deps.broker, raw);
        return sendJson(res, 202, { ok: true });
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
    }
    if (method === 'GET' && route === '/sessions') return sendJson(res, 200, { sessions: sessionList(store.snapshot) });
    if (method === 'GET' && route === '/stream') return openStream(req, res);
    if (method === 'GET' && route === '/stats') return sendJson(res, 200, deps.stats?.snapshot ?? EMPTY_STATS);

    if (method === 'GET' && route === '/diagnostics') return sendJson(res, 200, diagnose({ settingsFile: config.claudeSettingsFile, runnerPath: config.runnerPath }));
    if (await handleDesktopRoutes({ req, res, route, method, store, deps })) return;
    if (await handleRequestRoutes({ req, res, route, query: url.searchParams, method, deps })) return;

    const sub = /^\/sessions\/([^/]+)\/(events|hide|unhide)$/.exec(route);
    if (sub) {
      const id = decodeURIComponent(sub[1] ?? '');
      if (method === 'GET' && sub[2] === 'events') return sendJson(res, 200, { events: store.snapshot.events[id] ?? [] });
      if (method === 'POST' && sub[2] === 'hide') {
        return store.hide(id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'unknown session' });
      }
      if (method === 'POST' && sub[2] === 'unhide') {
        return store.unhide(id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'unknown session' });
      }
    }
    return sendJson(res, 404, { error: 'not found' });
  };

  return http.createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      process.stderr.write(`request failed: ${String(error)}\n`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
    });
  });
}

export const BIND_HOST = LOOPBACK;

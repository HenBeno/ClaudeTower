/**
 * agent-tower-hook: forwards a Claude Code hook event to the local collector.
 *
 * HARD RULES: zero dependencies, 300ms POST timeout, spool fallback,
 * always exit 0, never write anything to stdout or stderr.
 */
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

const POST_TIMEOUT_MS = 300;
const HEALTH_TIMEOUT_MS = 120;
const STDIN_TIMEOUT_MS = 500;
const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const MAX_SPOOL_BYTES = 5 * 1024 * 1024;
const PS_TIMEOUT_MS = 100;
const WIN_PS_TIMEOUT_MS = 8000;
const MAX_ANCESTORS = 6;
const WIN_MAX_ANCESTORS = 8;
const NOT_FOUND = 0;

const HOME_DIR = process.env.AGENT_TOWER_HOME || path.join(os.homedir(), '.agent-tower');
const PORT = Number(process.env.AGENT_TOWER_PORT) || 47821;
const SPOOL_FILE = path.join(HOME_DIR, 'spool.jsonl');
const TOKEN_FILE = path.join(HOME_DIR, 'token');
const PID_DIR = path.join(HOME_DIR, 'pids');

type Json = Record<string, unknown>;

function exitQuietly(): never {
  process.exit(0);
}

process.on('uncaughtException', exitQuietly);
process.on('unhandledRejection', exitQuietly);

function str(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined;
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keeps only the small fields the collector needs; drops file contents, responses, full prompts. */
function sanitizeToolInput(input: unknown): Json | undefined {
  if (!isRecord(input)) return undefined;
  const out: Json = {};
  for (const key of ['command', 'file_path', 'notebook_path', 'path', 'pattern', 'url', 'subagent_type']) {
    const v = str(input[key], 300);
    if (v) out[key] = v;
  }
  if (Array.isArray(input.todos)) {
    out.todos = input.todos.slice(0, 100).map((t) => {
      const todo = isRecord(t) ? t : {};
      return { content: str(todo.content, 120), status: str(todo.status, 20), activeForm: str(todo.activeForm, 120) };
    });
  }
  // Desktop plan items are the same shape as todos: short subject and status only.
  if (Array.isArray(input.items)) {
    out.items = input.items.slice(0, 100).map((t) => {
      const item = isRecord(t) ? t : {};
      return { content: str(item.content, 120), status: str(item.status, 20), activeForm: str(item.activeForm, 120) };
    });
  }
  return out;
}

function sanitize(raw: Json): Json {
  return {
    session_id: str(raw.session_id, 200),
    hook_event_name: str(raw.hook_event_name, 60),
    cwd: str(raw.cwd, 500),
    agent_id: str(raw.agent_id, 200),
    agent_type: str(raw.agent_type, 100),
    source: str(raw.source, 40),
    reason: str(raw.reason, 60),
    prompt: str(raw.prompt, 200),
    tool_name: str(raw.tool_name, 200),
    tool_input: sanitizeToolInput(raw.tool_input),
    error: str(raw.error, 200),
    is_interrupt: raw.is_interrupt === true ? true : undefined,
    message: str(raw.message, 300),
    notification_type: str(raw.notification_type, 60),
    task_id: str(raw.task_id, 100),
    task_subject: str(raw.task_subject, 200),
    // Short excerpt for the "what it finished" line; never the whole reply.
    last_assistant_message: str(raw.last_assistant_message, 400),
    // Local path only; the collector reads token usage from it (never sends it anywhere).
    transcript_path: str(raw.transcript_path, 1000),
  };
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (): void => resolve(Buffer.concat(chunks).toString('utf8'));
    const timer = setTimeout(done, STDIN_TIMEOUT_MS);
    process.stdin.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_STDIN_BYTES) chunks.push(chunk);
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on('error', done);
  });
}

function looksLikeClaude(command: string): boolean {
  const normalized = command.replace(/\\/g, '/');
  // The Claude desktop shell is also named Claude.exe. The session is the Claude Code process under it.
  if (/\/WindowsApps\/Claude_/i.test(normalized) && !/claude-code/i.test(normalized)) return false;
  return /(^|[\/\s"])claude(\.exe)?([\s"]|$)/i.test(normalized) || /claude-code|@anthropic-ai\/claude/i.test(normalized);
}

interface ProcInfo {
  ppid: number;
  command: string;
}

function lookupProcess(pid: number): ProcInfo | undefined {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'ppid=,command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const m = /^(\d+)\s+(.*)$/.exec(out);
    return m ? { ppid: Number(m[1]), command: m[2] ?? '' } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One PowerShell CIM walk. Starting PowerShell once per ancestor would blow the hook budget,
 * and the result is cached per session by the caller.
 */
function findClaudePidWindows(): number | undefined {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    `$id = ${process.ppid}`,
    '$rows = @()',
    `for ($i = 0; $i -lt ${WIN_MAX_ANCESTORS} -and $id -gt 1; $i++) {`,
    '$p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$id" -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine',
    'if (-not $p) { break }',
    '$rows += [pscustomobject]@{ pid = [int]$p.ProcessId; path = [string]$p.ExecutablePath; cmd = [string]$p.CommandLine; name = [string]$p.Name }',
    '$id = [int]$p.ParentProcessId',
    '}',
    '$rows | ConvertTo-Json -Compress',
  ].join('; ');
  try {
    const out = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: WIN_PS_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    if (!out) return undefined;
    const parsed: unknown = JSON.parse(out);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const pid = Number(row.pid);
      const command = `${String(row.path ?? '')} ${String(row.cmd ?? '')} ${String(row.name ?? '')}`;
      if (Number.isInteger(pid) && pid > 1 && looksLikeClaude(command)) return pid;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Walks up from the hook to the claude process. Hooks run under claude (sh -c on macOS,
 * PowerShell on Windows), so this is usually a few hops; the result is cached per session.
 */
function findClaudePid(): number | undefined {
  if (process.platform === 'win32') return findClaudePidWindows();
  let pid = process.ppid;
  for (let i = 0; i < MAX_ANCESTORS && pid > 1; i++) {
    const info = lookupProcess(pid);
    if (!info) return undefined;
    if (looksLikeClaude(info.command)) return pid;
    pid = info.ppid;
  }
  return undefined;
}

function safeName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100);
}

function cachedPid(sessionId: string, refresh: boolean): number | undefined {
  const file = path.join(PID_DIR, safeName(sessionId));
  if (!refresh) {
    try {
      const cached = Number(fs.readFileSync(file, 'utf8'));
      if (cached === NOT_FOUND) return undefined; // do not re-walk on every event
      if (Number.isInteger(cached) && cached > 1) return cached;
    } catch {
      /* not cached yet */
    }
  }
  const found = findClaudePid();
  try {
    fs.mkdirSync(PID_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, String(found ?? NOT_FOUND), { mode: 0o600 });
  } catch {
    /* best effort */
  }
  return found;
}

function spool(line: string): void {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
    const size = fs.existsSync(SPOOL_FILE) ? fs.statSync(SPOOL_FILE).size : 0;
    if (size > MAX_SPOOL_BYTES) return;
    fs.appendFileSync(SPOOL_FILE, `${line}\n`, { mode: 0o600 });
  } catch {
    /* never fail */
  }
}

function proofsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The token is sent only after the listener proves it holds the same token. */
function collectorProves(token: string): Promise<boolean> {
  const nonce = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve) => {
    const hardStop = setTimeout(() => resolve(false), HEALTH_TIMEOUT_MS);
    const req = http.get({ host: '127.0.0.1', port: PORT, path: `/health?nonce=${nonce}`, timeout: HEALTH_TIMEOUT_MS }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { if (body.length < 500) body += chunk; });
      res.on('end', () => {
        clearTimeout(hardStop);
        try {
          const json = JSON.parse(body) as { proof?: unknown };
          const expected = crypto.createHmac('sha256', token).update(nonce).digest('hex');
          resolve(typeof json.proof === 'string' && proofsMatch(json.proof, expected));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => {
      clearTimeout(hardStop);
      resolve(false);
    });
  });
}

function post(body: string, token: string): Promise<boolean> {
  return new Promise((resolve) => {
    const hardStop = setTimeout(() => resolve(false), POST_TIMEOUT_MS);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: '/events',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-agent-tower-token': token },
        timeout: POST_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          clearTimeout(hardStop);
          resolve((res.statusCode ?? 500) < 300);
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => {
      clearTimeout(hardStop);
      resolve(false);
    });
    req.end(body);
  });
}

async function main(): Promise<void> {
  const input = await readStdin();
  let raw: unknown;
  try {
    raw = JSON.parse(input.replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  if (!isRecord(raw) || typeof raw.session_id !== 'string') return;

  const payload = sanitize(raw);
  const sessionId = raw.session_id;
  const pid = cachedPid(sessionId, raw.hook_event_name === 'SessionStart');
  const windowId = /^[A-Za-z0-9_-]{1,100}$/.test(process.env.AGENT_TOWER_WINDOW_ID ?? '') ? process.env.AGENT_TOWER_WINDOW_ID : undefined;
  const line = JSON.stringify({ at: Date.now(), ...(pid ? { pid } : {}), ...(windowId ? { windowId } : {}), payload });

  let token = '';
  try {
    token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    /* collector never started */
  }
  const sent = token && (await collectorProves(token)) ? await post(line, token) : false;
  if (!sent) spool(line);
}

main().then(exitQuietly, exitQuietly);

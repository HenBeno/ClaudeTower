import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

const MAX_ANCESTORS = 12;
const PS_TIMEOUT_MS = 1500;
const WIN_PS_TIMEOUT_MS = 8000;

export interface TerminalRef<T> {
  /** Shell process id of the integrated terminal. */
  pid: number;
  terminal: T;
}

export type ParentLookup = (pid: number) => Promise<number | undefined>;

/** Parent pid via `ps`; undefined when the process is gone. */
export const psParentLookup: ParentLookup = (pid) =>
  new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: PS_TIMEOUT_MS }, (error, stdout) => {
      const ppid = Number(stdout.trim());
      resolve(error || !Number.isInteger(ppid) || ppid < 1 ? undefined : ppid);
    });
  });

const windowsParents = new Map<number, number | undefined>();

function powershellPath(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** One CIM walk from `startPid` upward. PowerShell startup is too slow to repeat per ancestor. */
function cacheWindowsParents(startPid: number): Promise<void> {
  const script = [
    `$id = ${startPid}`,
    '$rows = @()',
    `for ($i = 0; $i -lt ${MAX_ANCESTORS} -and $id -gt 1; $i++) {`,
    '$p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$id" -Property ProcessId,ParentProcessId',
    'if (-not $p) { break }',
    '$rows += [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId }',
    '$id = [int]$p.ParentProcessId',
    '}',
    'if ($rows.Count -eq 0) { "" } else { $rows | ConvertTo-Json -Compress }',
  ].join('; ');
  return new Promise((resolve) => {
    execFile(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: WIN_PS_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
    }, (error, stdout) => {
      if (!error && stdout.trim()) {
        try {
          const parsed: unknown = JSON.parse(stdout.trim());
          const rows = Array.isArray(parsed) ? parsed : [parsed];
          for (const row of rows) {
            if (typeof row !== 'object' || row === null) continue;
            const pid = Number((row as { pid?: unknown }).pid);
            const ppid = Number((row as { ppid?: unknown }).ppid);
            if (Number.isInteger(pid) && Number.isInteger(ppid) && ppid >= 1) windowsParents.set(pid, ppid);
          }
        } catch {
          // A malformed walk leaves the cache empty for this pid.
        }
      }
      if (!windowsParents.has(startPid)) windowsParents.set(startPid, undefined);
      resolve();
    });
  });
}

const windowsParentLookup: ParentLookup = async (pid) => {
  if (!Number.isInteger(pid) || pid < 1) return undefined;
  if (!windowsParents.has(pid)) await cacheWindowsParents(pid);
  return windowsParents.get(pid);
};

/** Parent pid for the current OS. Windows uses one PowerShell CIM walk; elsewhere `/bin/ps`. */
export const parentLookup: ParentLookup = (pid) => (process.platform === 'win32' ? windowsParentLookup(pid) : psParentLookup(pid));

/**
 * Finds the terminal whose shell is an ancestor of the claude process.
 * Walks claude -> parent -> ... and returns the first terminal shell it meets.
 */
export async function findTerminalForClaude<T>(
  terminals: readonly TerminalRef<T>[],
  claudePid: number,
  parentOf: ParentLookup,
): Promise<T | undefined> {
  const byPid = new Map(terminals.map((t) => [t.pid, t.terminal]));
  let pid: number | undefined = claudePid;
  for (let i = 0; i < MAX_ANCESTORS && pid !== undefined && pid > 1; i++) {
    const hit = byPid.get(pid);
    if (hit !== undefined) return hit;
    pid = await parentOf(pid);
  }
  return undefined;
}

export function resolveHome(override: string): string {
  const fallback = process.env.AGENT_TOWER_HOME || path.join(os.homedir(), '.agent-tower');
  const value = override.trim();
  if (!value) return fallback;
  // A workspace must not point the token reader at a UNC share (SMB/NTLM).
  if (value.startsWith('\\\\') || value.startsWith('//') || !path.isAbsolute(value)) return fallback;
  return value;
}

export function readToken(home: string): string | undefined {
  try {
    return fs.readFileSync(path.join(home, 'token'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Incremental SSE parser: feed chunks, get the `data:` payloads of complete events. */
export class SseParser {
  private buffer = '';

  push(chunk: string): string[] {
    this.buffer += chunk;
    const out: string[] = [];
    let split: number;
    while ((split = this.buffer.indexOf('\n\n')) >= 0) {
      const frame = this.buffer.slice(0, split);
      this.buffer = this.buffer.slice(split + 2);
      const data = frame.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
      if (data.length > 0) out.push(data.join('\n'));
    }
    return out;
  }
}

export interface FocusCommand {
  id: string;
  type: 'focus';
  claudePid?: number;
  cwd?: string;
}

export function parseCommand(raw: string): FocusCommand | undefined {
  try {
    const value = JSON.parse(raw) as Partial<FocusCommand>;
    return value.type === 'focus' && typeof value.id === 'string' ? (value as FocusCommand) : undefined;
  } catch {
    return undefined;
  }
}

export interface Registration {
  windowId: string;
  folders: string[];
  terminals: { name: string; pid: number }[];
}

const HEALTH_TIMEOUT_MS = 1000;

function proofsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function collectorProves(port: number, token: string): Promise<boolean> {
  const nonce = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/health?nonce=${nonce}`, timeout: HEALTH_TIMEOUT_MS }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { if (body.length < 500) body += chunk; });
      res.on('end', () => {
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
    req.on('error', () => resolve(false));
  });
}

/** Minimal client for the collector's window API (loopback + token). */
export class CollectorClient {
  constructor(private readonly port: number, private readonly token: () => string | undefined) {}

  private async request(method: string, urlPath: string, body?: unknown): Promise<number> {
    const token = this.token();
    if (!token) return 0;
    if (!(await collectorProves(this.port, token))) return 0;
    return new Promise((resolve) => {
      const req = http.request(
        { host: '127.0.0.1', port: this.port, path: urlPath, method, timeout: 3000, headers: { 'x-agent-tower-token': token, 'content-type': 'application/json' } },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(0));
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  register(info: Registration): Promise<number> {
    return this.request('POST', '/windows', info);
  }

  unregister(windowId: string): Promise<number> {
    return this.request('DELETE', `/windows/${encodeURIComponent(windowId)}`);
  }

  ack(windowId: string, commandId: string, ok: boolean): Promise<number> {
    return this.request('POST', `/windows/${encodeURIComponent(windowId)}/ack`, { commandId, ok });
  }

  /** Opens the command stream. Returns a stop function. Reconnects with backoff until stopped. */
  listen(windowId: string, onCommand: (command: FocusCommand) => void): () => void {
    let stopped = false;
    let req: http.ClientRequest | undefined;
    let delay = 1000;
    const connect = (): void => {
      const token = this.token();
      if (stopped) return;
      if (!token) return void setTimeout(connect, 5000);
      const parser = new SseParser();
      const retry = (): void => {
        if (stopped) return;
        delay = Math.min(delay * 2, 15000);
        setTimeout(connect, delay);
      };
      void collectorProves(this.port, token).then((ok) => {
        if (stopped) return;
        if (!ok) return retry();
        req = http.get(
          { host: '127.0.0.1', port: this.port, path: `/windows/${encodeURIComponent(windowId)}/commands`, headers: { 'x-agent-tower-token': token } },
          (res) => {
            if (res.statusCode !== 200) return void res.resume();
            delay = 1000;
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              for (const raw of parser.push(chunk)) {
                const command = parseCommand(raw);
                if (command) onCommand(command);
              }
            });
          },
        );
        req.on('close', retry);
        req.on('error', () => undefined);
      });
    };
    connect();
    return () => {
      stopped = true;
      req?.destroy();
    };
  }
}

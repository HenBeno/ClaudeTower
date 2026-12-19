import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { CliEnv } from './env';
import { parseSettings, readIfExists } from './files';
import { isAgentLoaded } from './launchd';
import { HOOK_EVENTS, installedEvents, permissionHookInstalled } from './settings';

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const MIN_NODE_MAJOR = 20;
const HEALTH_TIMEOUT_MS = 1000;
const PRIVATE_MODE = 0o600;

function proofsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function health(port: number, token: string | undefined): Promise<boolean> {
  if (!token) {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: HEALTH_TIMEOUT_MS }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
    });
  }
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

function settingsCheck(env: CliEnv): Check {
  try {
    const found = installedEvents(parseSettings(readIfExists(env.settingsPath), env.settingsPath));
    const events = new Set(found.map((f) => f.event));
    const missing = HOOK_EVENTS.filter((e) => !events.has(e));
    const runtime = env.platform === 'win32' ? env.nodePath.replace(/'/g, "''") : env.nodePath;
    const appBinary = env.platform === 'win32' ? 'Agent Tower.exe' : 'Agent Tower.app';
    const wrongNode = found.filter((f) => !f.command.includes(runtime) && !f.command.includes(appBinary));
    if (missing.length > 0) return { name: 'hooks in settings.json', ok: false, detail: `missing: ${missing.join(', ')} (run install)` };
    if (wrongNode.length > 0) return { name: 'hooks in settings.json', ok: false, detail: 'hook uses a different node path than this CLI (run install again)' };
    return { name: 'hooks in settings.json', ok: true, detail: `${events.size} events registered` };
  } catch (error) {
    return { name: 'hooks in settings.json', ok: false, detail: (error as Error).message };
  }
}

function permissionHookCheck(env: CliEnv): Check {
  const name = 'widget approvals (PermissionRequest hook)';
  try {
    const registered = permissionHookInstalled(parseSettings(readIfExists(env.settingsPath), env.settingsPath));
    const built = fs.existsSync(env.permissionHookPath);
    return { name, ok: registered && built, detail: registered ? (built ? 'registered' : `${env.permissionHookPath} missing`) : 'not registered (run install)' };
  } catch (error) {
    return { name, ok: false, detail: (error as Error).message };
  }
}

function tokenCheck(env: CliEnv): Check {
  const file = path.join(env.homeDir, 'token');
  try {
    if (env.platform === 'win32') return { name: 'token file', ok: fs.existsSync(file), detail: `${file} (private to your Windows profile)` };
    const mode = fs.statSync(file).mode & 0o777;
    return { name: 'token file', ok: mode === PRIVATE_MODE, detail: `${file} mode ${mode.toString(8)}${mode === PRIVATE_MODE ? '' : ' (expected 600)'}` };
  } catch {
    return { name: 'token file', ok: false, detail: `${file} not found (start the collector once)` };
  }
}

export async function doctor(env: CliEnv): Promise<Check[]> {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const spool = path.join(env.homeDir, 'spool.jsonl');
  const spoolSize = fs.existsSync(spool) ? fs.statSync(spool).size : 0;
  let token: string | undefined;
  try { token = fs.readFileSync(path.join(env.homeDir, 'token'), 'utf8').trim() || undefined; } catch { token = undefined; }
  const reachable = await health(env.port, token);
  return [
    { name: 'runtime', ok: path.isAbsolute(env.nodePath) && (env.runtime.runAsNode || nodeMajor >= MIN_NODE_MAJOR), detail: `${env.nodePath} (node v${process.versions.node})` },
    { name: 'hook script', ok: fs.existsSync(env.hookPath), detail: env.hookPath },
    { name: 'collector build', ok: fs.existsSync(env.collectorPath), detail: env.collectorPath },
    settingsCheck(env),
    permissionHookCheck(env),
    tokenCheck(env),
    { name: 'collector reachable', ok: reachable, detail: `http://127.0.0.1:${env.port}/health` },
    ...(env.service !== 'launchd' ? [] : [{
      name: 'LaunchAgent',
      ok: fs.existsSync(env.plistPath) && (env.skipLaunchctl || isAgentLoaded()),
      detail: `${env.plistPath}${fs.existsSync(env.plistPath) ? '' : ' (not installed)'}`,
    }]),
    { name: 'spool backlog', ok: spoolSize === 0 || reachable, detail: spoolSize === 0 ? 'empty' : `${spoolSize} bytes waiting for the collector` },
  ];
}

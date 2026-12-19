import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveEnv, type CliEnv } from './env';
import { install, uninstall } from './install';
import { HOOK_EVENTS, HOOK_MARKER, buildCommand, installedEvents, permissionHookInstalled } from './settings';

let sandbox: string;
let env: CliEnv;

const ORIGINAL = `{
    "model": "opus",
    "hooks": {
        "Notification": [
            { "matcher": "", "hooks": [ { "type": "command", "command": "say one" } ] },
            { "hooks": [ { "type": "command", "command": "say two" } ] }
        ],
        "PreToolUse": [
            { "matcher": "Bash", "hooks": [ { "type": "command", "command": "/usr/local/bin/guard" } ] }
        ]
    }
}
`;

const read = (file: string): string => fs.readFileSync(file, 'utf8');
const settings = (): Record<string, any> => JSON.parse(read(env.settingsPath));

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-cli-'));
  env = resolveEnv(
    {
      AGENT_TOWER_HOME: path.join(sandbox, 'home'),
      AGENT_TOWER_CLAUDE_DIR: path.join(sandbox, 'claude'),
      AGENT_TOWER_LAUNCH_AGENTS_DIR: path.join(sandbox, 'LaunchAgents'),
    },
    new Set(['--no-launchctl']),
  );
  fs.mkdirSync(env.claudeDir, { recursive: true });
});

afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

test('install keeps existing hooks, adds every event with the absolute node path', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  const s = settings();
  assert.equal(s.model, 'opus');
  assert.equal(s.hooks.Notification.length, 3, '2 existing + ours');
  assert.equal(s.hooks.Notification[0].hooks[0].command, 'say one');
  assert.equal(s.hooks.PreToolUse[0].hooks[0].command, '/usr/local/bin/guard');
  const found = installedEvents(s);
  assert.equal(found.length, HOOK_EVENTS.length);
  for (const f of found) {
    const absolute = process.platform === 'win32' ? f.command.includes(process.execPath) : f.command.startsWith(`'${process.execPath}'`);
    assert.ok(absolute, 'absolute node path, not bare "node"');
    assert.ok(f.command.includes(HOOK_MARKER));
  }
  assert.equal(s.hooks.Stop[0].hooks[0].async, true);
  assert.ok(read(env.settingsPath).includes('    "model"'), 'original 4-space indent kept');
  if (process.platform === 'darwin') {
    assert.ok(fs.existsSync(env.plistPath));
    assert.match(read(env.plistPath), /<key>KeepAlive<\/key>\s*<true\/>/);
  } else {
    assert.equal(fs.existsSync(env.plistPath), false, 'Windows starts the collector from the app, not launchd');
  }
});

test('install registers the blocking permission hook next to the async board hook, bounded by a timeout', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  const groups = settings().hooks.PermissionRequest as { hooks: { command: string; async?: boolean; timeout: number }[] }[];
  const handlers = groups.flatMap((g) => g.hooks);
  const board = handlers.find((h) => h.command.includes('agent-tower-hook.js'));
  const permission = handlers.find((h) => h.command.includes('agent-tower-permission-hook.js'));
  assert.equal(board?.async, true);
  assert.equal(permission?.async, undefined, 'must be synchronous to return a decision');
  assert.equal(permission?.timeout, 70);
  const permissionPath = process.platform === 'win32' ? permission?.command.includes(process.execPath) : permission?.command.startsWith(`'${process.execPath}'`);
  assert.ok(permissionPath);
  assert.equal(permissionHookInstalled(settings()), true);
  assert.equal(Object.values(settings().hooks).flat().filter((g: any) => g.hooks.some((h: any) => h.command.includes('permission-hook'))).length, 1, 'only for PermissionRequest');
});

test('install is idempotent: a second run does not duplicate handlers', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  const once = read(env.settingsPath);
  install(env, false);
  assert.equal(read(env.settingsPath), once);
  assert.equal(installedEvents(settings()).length, HOOK_EVENTS.length);
});

test('uninstall restores settings.json byte-for-byte and removes the LaunchAgent', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  install(env, false);
  uninstall(env, false, false);
  assert.equal(read(env.settingsPath), ORIGINAL);
  assert.equal(fs.existsSync(env.plistPath), false);
  assert.equal(fs.existsSync(env.manifestPath), false);
});

test('install creates timestamped backups and the original copy', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  const backups = fs.readdirSync(env.backupDir);
  assert.ok(backups.includes('settings.original.json'));
  assert.ok(backups.some((b) => /^settings\.\d{4}-.*\.json$/.test(b)));
  assert.equal(read(env.originalBackupPath), ORIGINAL);
});

test('uninstall keeps unrelated edits made after install', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  fs.writeFileSync(env.settingsPath, JSON.stringify({ ...settings(), theme: 'dark' }, null, 4));
  uninstall(env, false, false);
  const s = settings();
  assert.equal(s.theme, 'dark');
  assert.equal(s.hooks.Notification.length, 2);
  assert.equal(installedEvents(s).length, 0);
  assert.equal(s.hooks.SessionStart, undefined);
});

test('no settings.json before install: uninstall removes the file we created', () => {
  install(env, false);
  assert.ok(fs.existsSync(env.settingsPath));
  uninstall(env, false, false);
  assert.equal(fs.existsSync(env.settingsPath), false);
});

test('invalid settings.json is never modified', () => {
  fs.writeFileSync(env.settingsPath, '{ not json');
  assert.throws(() => install(env, false), /not valid JSON/);
  assert.equal(read(env.settingsPath), '{ not json');
  assert.equal(fs.existsSync(env.plistPath), false);
});

test('dry run writes nothing', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  const report = install(env, true);
  assert.match(report.lines.join('\n'), /dry run/);
  assert.equal(read(env.settingsPath), ORIGINAL);
  assert.equal(fs.existsSync(env.plistPath), false);
  assert.equal(fs.existsSync(env.homeDir), false);
});

test('hook command quotes paths with spaces and single quotes', () => {
  assert.equal(buildCommand('/a b/node', "/x/it's/agent-tower-hook.js"), `'/a b/node' '/x/it'\\''s/agent-tower-hook.js'`);
});

test('uninstall --purge deletes the data directory; backups are private (600)', () => {
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  if (process.platform === 'win32') assert.equal(fs.existsSync(env.originalBackupPath), true);
  else assert.equal(fs.statSync(env.originalBackupPath).mode & 0o777, 0o600);
  uninstall(env, false, true);
  assert.equal(fs.existsSync(env.homeDir), false);
});

function appEnv(platform: NodeJS.Platform, exe: string): CliEnv {
  return resolveEnv(
    { AGENT_TOWER_HOME: path.join(sandbox, 'home'), AGENT_TOWER_CLAUDE_DIR: path.join(sandbox, 'claude'), AGENT_TOWER_LAUNCH_AGENTS_DIR: path.join(sandbox, 'LaunchAgents') },
    new Set(),
    { runtime: { exe, runAsNode: true }, service: 'app', platform },
  );
}

test('app mode (macOS): hooks run through the app binary as node, no LaunchAgent is written', () => {
  env = appEnv('darwin', '/Applications/Agent Tower.app/Contents/MacOS/Agent Tower');
  fs.writeFileSync(env.settingsPath, ORIGINAL);
  install(env, false);
  const stop = settings().hooks.Stop.at(-1).hooks[0];
  assert.ok(stop.command.startsWith(`ELECTRON_RUN_AS_NODE=1 '/Applications/Agent Tower.app/Contents/MacOS/Agent Tower' `));
  assert.equal(fs.existsSync(env.plistPath), false);
  uninstall(env, false, false);
  assert.equal(read(env.settingsPath), ORIGINAL, 'restored byte-for-byte');
});

test('app mode (Windows): PowerShell hooks with onFailure continue; the permission hook stays synchronous', () => {
  env = appEnv('win32', 'C:\\Users\\me\\AppData\\Local\\Programs\\agent-tower\\Agent Tower.exe');
  install(env, false);
  const s = settings();
  const board = s.hooks.PreToolUse.at(-1).hooks[0];
  assert.equal(board.shell, 'powershell');
  assert.equal(board.async, true);
  const permission = s.hooks.PermissionRequest.at(-1).hooks[0];
  assert.equal(permission.shell, 'powershell');
  assert.equal(permission.onFailure, 'continue');
  assert.equal(permission.async, undefined);
  assert.equal(installedEvents(s).length, HOOK_EVENTS.length);
  assert.ok(permissionHookInstalled(s));
  uninstall(env, false, false);
  assert.equal(fs.existsSync(env.settingsPath), false, 'settings.json did not exist before: removed again');
});

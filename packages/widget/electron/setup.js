'use strict';
// Standalone-app setup: start the collector, connect/disconnect the Claude Code hooks, open at login.
// The app binary is the runtime: the collector and every hook run as `<app> <script>` with
// ELECTRON_RUN_AS_NODE=1, so the user's machine needs no Node. Install/uninstall reuse the CLI code
// (backup, existing hooks preserved, exact restore), so the two paths can never drift apart.
const { app, dialog } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PACKAGES_DIR = path.resolve(__dirname, '../..');
const HEALTH_TIMEOUT_MS = 800;
const START_POLL_MS = 250;
const START_TRIES = 24; // ~6s for a cold start (antivirus scans on Windows can be slow)

const cli = (name) => require(path.join(PACKAGES_DIR, 'cli', 'dist', `${name}.js`));

/** CLI environment for this app: hooks and collector run through this very binary. */
function appEnv() {
  const { resolveEnv } = cli('env');
  return resolveEnv(process.env, new Set(), {
    packagesDir: PACKAGES_DIR,
    runtime: { exe: process.execPath, runAsNode: true },
    service: 'app',
  });
}

function readToken(homeDir) {
  try { return fs.readFileSync(path.join(homeDir, 'token'), 'utf8').trim(); } catch { return ''; }
}

function proofsMatch(provided, expected) {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** True only when the listener proves it holds our token. A bare 200 is not enough: an impostor can return that. */
function healthy(port) {
  const token = readToken(appEnv().homeDir);
  if (!token) return Promise.resolve(false);
  const nonce = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/health?nonce=${nonce}`, timeout: HEALTH_TIMEOUT_MS }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 500) body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          const expected = crypto.createHmac('sha256', token).update(nonce).digest('hex');
          resolve(typeof json.proof === 'string' && proofsMatch(json.proof, expected));
        } catch { resolve(false); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let collector;

/** Starts the collector as a child process unless one already answers (a dev LaunchAgent, or an earlier app run). */
async function ensureCollector(port) {
  if (await healthy(port)) return true;
  const env = appEnv();
  fs.mkdirSync(env.homeDir, { recursive: true, mode: 0o700 });
  const log = fs.openSync(env.logFile, 'a', 0o600);
  collector = spawn(process.execPath, [env.collectorPath], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', log, log],
    windowsHide: true,
  });
  fs.closeSync(log);
  collector.on('exit', () => { collector = undefined; });
  for (let i = 0; i < START_TRIES; i++) {
    if (await healthy(port)) return true;
    await sleep(START_POLL_MS);
  }
  return false;
}

function stopCollector() {
  collector?.kill();
}

/** 'connected' | 'stale' (our hooks, but for another app path: moved or reinstalled) | 'none' */
function hookStatus() {
  try {
    const env = appEnv();
    const { parseSettings, readIfExists } = cli('files');
    const { installedEvents } = cli('settings');
    const found = installedEvents(parseSettings(readIfExists(env.settingsPath), env.settingsPath));
    if (found.length === 0) return 'none';
    const exe = process.platform === 'win32' ? process.execPath.replace(/'/g, "''") : process.execPath;
    return found.every((f) => f.command.includes(exe)) ? 'connected' : 'stale';
  } catch {
    return 'none';
  }
}

function connect() {
  const { install } = cli('install');
  install(appEnv(), false);
}

function disconnect() {
  const { uninstall } = cli('install');
  uninstall(appEnv(), false, false);
}

/** macOS: a hook path inside a DMG or a translocated quarantine copy would break once it is ejected/moved. */
function unstableLocation() {
  if (process.platform !== 'darwin') return false;
  return /\/AppTranslocation\/|^\/Volumes\//.test(process.execPath);
}

async function offerMoveToApplications() {
  if (process.platform !== 'darwin' || app.isInApplicationsFolder()) return;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Move to Applications', 'Not now'],
    defaultId: 0,
    message: 'Move Agent Tower to the Applications folder?',
    detail: 'Claude Code will run Agent Tower from where it is installed, so it needs a permanent place.',
  });
  if (response === 0) app.moveToApplicationsFolder(); // relaunches from /Applications on success
}

const CONNECT_DETAIL = [
  'Agent Tower adds hooks to ~/.claude/settings.json so it can see your sessions and show approvals.',
  'Your existing hooks are kept, and a backup is saved. "Disconnect" in the tray menu restores the original file.',
  'Sessions that are already running pick this up after you restart them.',
].join('\n\n');

/** First run (or after a move): ask once, then connect. Returns the resulting status. */
/** `force` re-runs the install even when hooks exist (e.g. the permission hook is missing): the page's Connect button. */
async function connectFlow({ ask, force = false }) {
  const status = hookStatus();
  if (status === 'connected' && !force) return status;
  if (unstableLocation()) {
    await dialog.showMessageBox({ type: 'warning', message: 'Install Agent Tower first', detail: 'Drag Agent Tower to the Applications folder and open it from there.' });
    return status;
  }
  if (status === 'stale' || (status === 'connected' && force)) { connect(); return 'connected'; } // app moved or updated: follow it silently
  if (!ask) return status;
  const { response, checkboxChecked } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Connect', 'Not now'],
    defaultId: 0,
    cancelId: 1,
    message: 'Connect Agent Tower to Claude Code?',
    detail: CONNECT_DETAIL,
    checkboxLabel: 'Open Agent Tower at login',
    checkboxChecked: true,
  });
  if (response !== 0) return status;
  connect();
  app.setLoginItemSettings({ openAtLogin: checkboxChecked });
  return 'connected';
}

async function disconnectFlow() {
  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Disconnect', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: 'Disconnect Agent Tower from Claude Code?',
    detail: 'Removes the Agent Tower hooks from ~/.claude/settings.json (restoring the original file when nothing else changed). Agent Tower stays installed.',
  });
  if (response !== 0) return false;
  disconnect();
  app.setLoginItemSettings({ openAtLogin: false });
  return true;
}

module.exports = { appEnv, connect, connectFlow, disconnect, disconnectFlow, ensureCollector, hookStatus, offerMoveToApplications, stopCollector };

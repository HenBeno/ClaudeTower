#!/usr/bin/env node
'use strict';
// Launches the widget: Electron if it is installed, otherwise a Chrome --app window.
// Also makes sure a collector is running. The access token is read from the 600 token
// file here and handed to the UI in the URL fragment; it is never printed.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const homeDir = process.env.AGENT_TOWER_HOME || path.join(os.homedir(), '.agent-tower');
const port = Number(process.env.AGENT_TOWER_PORT) || 47821;
const root = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readToken() {
  try { return fs.readFileSync(path.join(homeDir, 'token'), 'utf8').trim(); } catch { return ''; }
}

function proofsMatch(provided, expected) {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function healthy() {
  const token = readToken();
  if (!token) return Promise.resolve(false);
  const nonce = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/health?nonce=${nonce}`, timeout: 800 }, (res) => {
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

async function ensureCollector() {
  if (await healthy()) return;
  console.log('collector not running: starting it in the background (install the LaunchAgent to keep it always on)');
  const child = spawn(process.execPath, [path.join(root, 'packages/collector/dist/index.js')], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  for (let i = 0; i < 20 && !(await healthy()); i++) await sleep(250);
}

function electronBinary() {
  try { return require(path.join(root, 'node_modules', 'electron')); } catch { return undefined; }
}

/** Opens a Chrome-style app window. The URL carries the token, so it is never printed. */
function openBrowserApp(url) {
  const args = [`--app=${url}`, '--window-size=380,600', '--window-position=40,40'];
  if (process.platform === 'darwin') {
    spawn('/usr/bin/open', ['-na', 'Google Chrome', '--args', ...args], { stdio: 'ignore' }).unref();
    return;
  }
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const bins = roots.flatMap((rootDir) => [
      path.join(rootDir, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(rootDir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]);
    const bin = bins.find((file) => fs.existsSync(file));
    if (!bin) throw new Error('Chrome or Edge is required when Electron is not installed');
    spawn(bin, args, { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  spawn('google-chrome', args, { detached: true, stdio: 'ignore' }).unref();
}

(async () => {
  await ensureCollector();
  const electron = electronBinary();
  if (electron && !process.argv.includes('--chrome')) {
    spawn(electron, [path.join(root, 'packages/widget/electron/main.js')], { detached: true, stdio: 'ignore', env: process.env }).unref();
    console.log('widget started (Electron)');
    return;
  }
  if (!(await healthy())) throw new Error('collector did not prove its identity');
  const token = readToken();
  const url = `http://127.0.0.1:${port}/ui#token=${token}`;
  openBrowserApp(url);
  console.log('widget started (Chrome --app window; Electron not installed, so no always-on-top)');
})().catch((e) => { console.error(e.message); process.exit(1); });

# Agent Tower – development guide

Always-on-top widget for macOS and Windows that shows running Claude Code sessions, fed by Claude Code hooks.

Distribution: a standalone Electron app (`npm run dist:mac` / `dist:win` -> `release/installers/`, see `INSTALL.md`). The app binary is the runtime: the collector and every hook run as `<app binary> <script>` with `ELECTRON_RUN_AS_NODE=1`, so users need no Node. On first launch the app asks to connect and reuses the CLI install code (`packages/widget/electron/setup.js`); it starts the collector as a child process and opens at login (`setLoginItemSettings`). The repo CLI + LaunchAgent stays the dev path on macOS.
- Windows hooks: `shell: "powershell"` (Git Bash may be missing), the hook process is started with redirected stdin/stdout so raw UTF-8 reaches it and its stdout reaches Claude Code (Agent Tower.exe is a GUI binary, and PowerShell's `&` pipeline drops that stdout), `onFailure: "continue"`; built by `packages/cli/src/hook-command.ts`. The permission hook prints ASCII-only JSON (`\uXXXX`) so no code page can garble it.
- Windows finds the Claude Code pid with one PowerShell CIM walk (cached per session). Claude app / Terminal / iTerm focus stay macOS-only and degrade to nothing on Windows. The tray title count is macOS-only (Windows uses the tooltip).

## Architecture
`Claude Code hook -> agent-tower-hook (POST, 300ms) -> agent-tower-collector (127.0.0.1:47821, state + SSE) -> agent-tower-widget`.
The hook is thin; all logic lives in the pure reducer in `packages/shared`, run by the collector.

```
packages/shared     types, reducer (state, event) => state, describeTool
packages/hook       agent-tower-hook.js, zero deps
packages/collector  node:http server, SSE, state.json, liveness, spool replay, /ui
packages/cli        install / uninstall / doctor, LaunchAgent (dev, macOS), hook-command (per-OS hook strings)
packages/widget     web UI (served at /ui) + Electron shell
packages/vscode     jump from a card to its terminal
packages/runner     Agent SDK sessions started from the widget
scripts/            replay sample hook payloads, test helpers
```

## Hard rules
- **Hook never blocks or breaks Claude Code** (the single exception is `agent-tower-permission-hook`, registered only for `PermissionRequest`: it waits at most 60s for a click in the widget, registered with timeout 70s; on any failure, timeout or missing answer it prints nothing and exits 0 so the normal dialog appears; it skips sessions with `AGENT_TOWER_RUNNER` set, and tools whose app shows its own approval card, `mcp__terminal__*` in the Claude desktop app, because an Allow from the widget never reaches that card): zero dependencies, 300ms POST timeout, spool fallback to `~/.agent-tower/spool.jsonl`, always `exit 0`, never write to stdout (stderr also silent). Registered with `async: true`.
- Hooks run without the interactive PATH (nvm/homebrew). `install` writes the **absolute runtime path** into the hook command: `process.execPath` (dev CLI) or the app binary (standalone app).
- Collector and hook use **only Node built-ins**. Bind `127.0.0.1` only. Random token in `~/.agent-tower/token`, mode `600`, sent as a header by hook/widget.
- **Never invent progress**: show a bar only when `TodoWrite` / task tools give real counts. No list, no bar.
- Never store full prompts: only a short title (60 chars) and an action description. No secrets in state/logs.
- `install` / `uninstall`: back up `~/.claude/settings.json`, preserve existing hooks, create/remove the LaunchAgent cleanly; uninstall restores the original state exactly. Test only against a sandbox `HOME` or `--dry-run` first.
- Electron window: frameless, `alwaysOnTop` level `'floating'`, `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })` (macOS), `app.dock.hide()` + `LSUIElement`, Tray icon (macOS template / Windows amber); closing hides, does not quit.

## Conventions
- TypeScript, compiled with `tsc` to plain JS; ESM-free CommonJS output for the hook so it starts fast.
- Immutable state: the reducer returns new objects, never mutates.
- Small files (<400 lines typical), functions <50 lines, early returns, named constants for timeouts/limits (port 47821, 300ms, 30s liveness, 10min stale, 200 events per session).
- Validate all input at the collector boundary (hook payloads are external data).
- Tests: built-in `node:test`, one test per hook event; target 80%+ coverage.
- The UI is a plain web page first; Electron is only a wrapper.

## Commands
```bash
npm run build        # tsc -b
npm test             # node --test on compiled output
npm run collector    # start collector in foreground
npm run replay       # replay sample hook payloads into the collector
npm run widget       # open the widget (Electron, or Chrome --app fallback)
npm run dist:mac     # standalone .dmg (x64 + arm64), ad-hoc signed, not notarized
npm run dist:win     # standalone NSIS .exe (x64, per-user), unsigned
node packages/cli/dist/index.js install|uninstall|doctor
```

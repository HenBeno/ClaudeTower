import * as crypto from 'node:crypto';
import { CollectorClient, findTerminalForClaude, parentLookup, readToken, resolveHome, type FocusCommand, type TerminalRef } from './lib';

// Minimal slice of the VS Code API we use (keeps the extension free of @types/vscode).
interface VsTerminal {
  name: string;
  processId: PromiseLike<number | undefined>;
  show(preserveFocus?: boolean): void;
}
interface Disposable { dispose(): void }
interface VsCode {
  window: {
    terminals: readonly VsTerminal[];
    onDidOpenTerminal(cb: () => void): Disposable;
    onDidCloseTerminal(cb: () => void): Disposable;
  };
  workspace: {
    workspaceFolders: readonly { uri: { fsPath: string } }[] | undefined;
    getConfiguration(section: string): { get<T>(key: string, fallback: T): T };
  };
}
interface ExtensionContext {
  subscriptions: Disposable[];
  environmentVariableCollection: { persistent: boolean; replace(name: string, value: string): void };
}

const HEARTBEAT_MS = 15_000;
const ENV_NAME = 'AGENT_TOWER_WINDOW_ID';

let cleanup: (() => Promise<void>) | undefined;

async function terminalRefs(vscode: VsCode): Promise<TerminalRef<VsTerminal>[]> {
  const refs = await Promise.all(vscode.window.terminals.map(async (terminal) => ({ pid: await terminal.processId, terminal })));
  return refs.filter((r): r is TerminalRef<VsTerminal> => typeof r.pid === 'number');
}

export function activate(context: ExtensionContext): void {
  const vscode = require('vscode') as VsCode;
  const config = vscode.workspace.getConfiguration('agentTower');
  const home = resolveHome(config.get<string>('home', ''));
  const client = new CollectorClient(config.get<number>('port', 47821), () => readToken(home));
  const windowId = crypto.randomUUID();

  // New terminals inherit the id, so the hook can tell which window a session belongs to.
  context.environmentVariableCollection.persistent = false;
  context.environmentVariableCollection.replace(ENV_NAME, windowId);

  const register = async (): Promise<void> => {
    const refs = await terminalRefs(vscode);
    await client.register({
      windowId,
      folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      terminals: refs.map((r) => ({ name: r.terminal.name, pid: r.pid })),
    });
  };

  const onFocus = async (command: FocusCommand): Promise<void> => {
    const refs = await terminalRefs(vscode);
    const terminal = command.claudePid ? await findTerminalForClaude(refs, command.claudePid, parentLookup) : undefined;
    terminal?.show(false);
    await client.ack(windowId, command.id, terminal !== undefined);
  };

  void register();
  const timer = setInterval(() => void register(), HEARTBEAT_MS);
  const stopListening = client.listen(windowId, (command) => void onFocus(command));
  context.subscriptions.push(
    vscode.window.onDidOpenTerminal(() => void register()),
    vscode.window.onDidCloseTerminal(() => void register()),
  );

  cleanup = async () => {
    clearInterval(timer);
    stopListening();
    await client.unregister(windowId);
  };
}

export async function deactivate(): Promise<void> {
  await cleanup?.();
}

/**
 * Builds the hook "command" for settings.json on each OS.
 *
 * The runtime is either a real node binary (dev install from the repo) or the Agent Tower app's own
 * Electron binary with ELECTRON_RUN_AS_NODE=1 (standalone install: the machine may have no node at all;
 * VS Code runs its CLI the same way).
 *
 * macOS: Claude Code runs the command with `sh -c`, so POSIX single quotes.
 * Windows: we pin `shell: "powershell"` (it exists on every Windows; Git Bash may not).
 * `onFailure: "continue"` because a failing shell-form hook on Windows can otherwise block the action.
 * Paths are always absolute: hooks do not get the interactive PATH.
 */

export interface HookRuntime {
  exe: string;
  /** True for the Electron app binary: needs ELECTRON_RUN_AS_NODE=1 to behave as node. */
  runAsNode: boolean;
}

export interface HookCommand {
  command: string;
  shell?: 'powershell';
  onFailure?: 'continue';
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Agent Tower.exe is a GUI binary. PowerShell's `&` pipeline does not capture its stdout, so a
 * permission decision never reaches Claude Code and the question stays open. Start the process with
 * redirected handles and copy the raw UTF-8 bytes both ways. Claude writes UTF-8; a console reader
 * would decode Hebrew with the OEM code page.
 */
function windowsCommand(runtime: HookRuntime, script: string): string {
  const asNode = runtime.runAsNode ? "$psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'; " : '';
  const argument = psQuote(`"${script.replace(/"/g, '\\"')}"`);
  return [
    'try {',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo;',
    `$psi.FileName = ${psQuote(runtime.exe)};`,
    `$psi.Arguments = ${argument};`,
    '$psi.UseShellExecute = $false;',
    '$psi.RedirectStandardInput = $true;',
    '$psi.RedirectStandardOutput = $true;',
    '$psi.RedirectStandardError = $true;',
    '$psi.CreateNoWindow = $true;',
    asNode,
    '$p = [Diagnostics.Process]::Start($psi);',
    '$in = [Console]::OpenStandardInput();',
    '$ms = New-Object IO.MemoryStream;',
    '$in.CopyTo($ms);',
    '$bytes = $ms.ToArray();',
    '$p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length);',
    '$p.StandardInput.Close();',
    '$out = $p.StandardOutput.BaseStream;',
    '$stdout = [Console]::OpenStandardOutput();',
    '$buf = New-Object byte[] 4096;',
    'while (($n = $out.Read($buf, 0, $buf.Length)) -gt 0) { $stdout.Write($buf, 0, $n) };',
    '$stdout.Flush();',
    '$p.WaitForExit()',
    '} catch { } finally { if ($p -and -not $p.HasExited) { $p.Kill() } }; exit 0',
  ].join(' ');
}

export function hookCommand(runtime: HookRuntime, script: string, platform: NodeJS.Platform): HookCommand {
  if (platform === 'win32') {
    return { command: windowsCommand(runtime, script), shell: 'powershell', onFailure: 'continue' };
  }
  const asNode = runtime.runAsNode ? 'ELECTRON_RUN_AS_NODE=1 ' : '';
  return { command: `${asNode}${shQuote(runtime.exe)} ${shQuote(script)}` };
}

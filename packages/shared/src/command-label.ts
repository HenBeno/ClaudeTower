import { asRecord, asString, basename } from './text';

const LABEL_MAX = 30;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(['sudo', 'npx', 'env', 'time', 'nohup', 'command']);
const MCP_TOOL = /^mcp__.+__([^_].*)$/;

/** "mcp__terminal__run_in_terminal" -> "run_in_terminal": the server prefix only adds noise. */
export function shortToolName(name: string): string {
  return (MCP_TOOL.exec(name)?.[1] ?? name).slice(0, LABEL_MAX);
}

/** "git push", "npm test", "rm", or the tool name. Program + subcommand only: no paths, args or secrets. */
export function commandLabel(toolName: string | undefined, toolInput: unknown): string {
  const tool = shortToolName(toolName ?? 'tool');
  const command = tool === 'Bash' ? asString(asRecord(toolInput).command) : undefined;
  if (!command) return tool.slice(0, LABEL_MAX);
  const words = command.trim().split(/\s+/).filter((w) => !ENV_ASSIGN.test(w));
  while (words.length > 1 && WRAPPERS.has(words[0] ?? '')) words.shift();
  const program = basename(words[0] ?? 'shell');
  const sub = words[1];
  const withSub = sub && /^[a-z][a-z0-9:-]*$/.test(sub) ? `${program} ${sub}` : program;
  return withSub.slice(0, LABEL_MAX);
}

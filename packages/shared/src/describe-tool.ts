import { commandLabel } from './command-label';
import { asRecord, asString, basename, truncate } from './text';

const BASH_MAX_CHARS = 50;
const TASK_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList']);

function fileLabel(input: Record<string, unknown>): string {
  const path = asString(input.file_path) ?? asString(input.notebook_path) ?? asString(input.path);
  return path ? basename(path) : 'file';
}

function describeMcp(name: string): string {
  const [, server, ...rest] = name.split('__');
  const tool = rest.join('__');
  return server && tool ? `${server}: ${tool}` : `Using ${name}`;
}

/** Translates a tool call into a short human-readable activity line. */
export function describeTool(name: string, rawInput?: unknown): string {
  const input = asRecord(rawInput);
  if (TASK_TOOLS.has(name) || name === 'mcp__ccd_turn__update_plan') return 'Updating tasks';
  if (name.startsWith('mcp__')) return describeMcp(name);
  switch (name) {
    case 'Read':
      return `Reading ${fileLabel(input)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `Editing ${fileLabel(input)}`;
    case 'Write':
      return `Writing ${fileLabel(input)}`;
    case 'Bash': {
      const cmd = asString(input.command);
      return cmd ? `Running: ${commandLabel('Bash', input)}` : 'Running a command';
    }
    case 'Grep': {
      const pattern = asString(input.pattern);
      return pattern ? `Searching: ${truncate(pattern, BASH_MAX_CHARS)}` : 'Searching code';
    }
    case 'Glob': {
      const pattern = asString(input.pattern);
      return pattern ? `Finding files: ${truncate(pattern, BASH_MAX_CHARS)}` : 'Finding files';
    }
    case 'WebFetch': {
      const url = asString(input.url);
      return `Fetching ${url ? hostOf(url) : 'a page'}`;
    }
    case 'WebSearch':
      return 'Searching the web';
    case 'Task':
    case 'Agent':
      return `Delegating to ${asString(input.subagent_type) ?? 'a subagent'}`;
    default:
      return `Using ${name}`;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return truncate(url, BASH_MAX_CHARS);
  }
}

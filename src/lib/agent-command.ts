// The coding agents a runner can start: Claude Code and Codex, and the command line for each kind of run.
import fs from 'node:fs';

export type Tool = 'claude' | 'codex';
export const TOOL_NAME: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
export const isTool = (lane: string): lane is Tool => lane === 'claude' || lane === 'codex';
export const otherTool = (t: Tool): Tool => (t === 'claude' ? 'codex' : 'claude');

/** The only tools a Claude spec run has, and the ones it is refused outright. */
export const SPEC_TOOLS = 'Read,Grep,Glob';
export const SPEC_DENIED_TOOLS = 'Bash Edit Write MultiEdit NotebookEdit WebFetch WebSearch Task';

/** A Claude spec run, confined to its view: only the built-in Read, Grep and Glob exist (--tools); no MCP server
 *  (--strict-mcp-config with an empty config); no user, project or local settings (--setting-sources ""), so no allow
 *  rule from elsewhere applies; the only allow rules are those three tools under the view, and dontAsk refuses every
 *  other use (a path outside the view included) instead of asking. The run's cwd is the view. Variadic flags come
 *  before --model so none of them swallows the prompt. */
export function specClaudeArgs(model: string, view: string, prompt: string): string[] {
  const roots = [...new Set([view, (() => { try { return fs.realpathSync(view); } catch { return view; } })()])].map((d) => d.replace(/\/+$/, '')); // not-board: a repo view
  const allow = roots.flatMap((d) => ['Read', 'Grep', 'Glob'].map((t) => `${t}(/${d}/**)`));
  return ['-p', '--tools', SPEC_TOOLS, '--disallowedTools', SPEC_DENIED_TOOLS, '--permission-mode', 'dontAsk', '--setting-sources', '',
    '--settings', JSON.stringify({ permissions: { allow, defaultMode: 'dontAsk' } }), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    ...(model ? ['--model', model] : []), '--output-format', 'stream-json', '--verbose', prompt];
}

/** The agent command for a phase. Claude: `claude -p` with auto permissions in the worktree; Codex: `codex exec`. */
export function agentCommand(tool: Tool, phase: 'build' | 'fix' | 'review' | 'spec', o: { model: string; prompt: string; dir: string; session: string; resume?: boolean }): { cmd: string; args: string[] } {
  // A spec run (draft or review) only reads: Claude gets the file-read tools and no shell at all (a git subcommand can
  // still write, e.g. `git show --output=`), Codex its read-only sandbox; the git facts it needs are in the prompt.
  if (phase === 'spec') {
    if (tool === 'claude') return { cmd: 'claude', args: specClaudeArgs(o.model, o.dir, o.prompt) };
    return { cmd: 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-C', o.dir, o.prompt] };
  }
  if (tool === 'claude') {
    const out = ['--output-format', 'stream-json', '--verbose'];
    const model = o.model ? ['--model', o.model] : [];
    if (phase === 'review') return { cmd: 'claude', args: ['-p', ...model, ...out, '--allowedTools', 'Read Grep Glob Bash(git log:*) Bash(git diff:*) Bash(git show:*)', o.prompt] };
    return { cmd: 'claude', args: ['-p', ...(o.resume ? ['--resume', o.session] : ['--session-id', o.session]), ...model, '--permission-mode', 'auto', ...out, o.prompt] };
  }
  if (phase === 'review') return { cmd: 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-C', o.dir, o.prompt] };
  return { cmd: 'codex', args: ['exec', '--full-auto', '--skip-git-repo-check', '-C', o.dir, o.prompt] };
}

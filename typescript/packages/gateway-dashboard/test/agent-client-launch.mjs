import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentSetupPresentation, shellQuote } from '../src/agent-configs.ts';
import { CODEX_NONINTERACTIVE_ARGS } from '../../../integration/endpoint/clients/codex-egress.ts';
import { FINAL_ANSWER } from './agent-client-provider.mjs';

export const pins = JSON.parse(await readFile(new URL('./agent-clients.pins.json', import.meta.url), 'utf8')).clients;
export const TOOL_OUTPUT = 'TOKEDEX_TOOL_OK';
export const COMMAND = `printf ${TOOL_OUTPUT}`;
export const PROMPT = `Run ${COMMAND} with your shell tool, then say you are done.`;
const DESCRIPTION = 'Print the fixture value';

const lastLine = (text) => text.split('\n').at(-1);
export const withLastLine = (text, line) => [...text.split('\n').slice(0, -1), line].join('\n');

/**
 * Per agent: where its generated config is saved, the call to its shell tool,
 * the call that ends its task when text does not, and how its generated
 * command runs once without a terminal. Only flags that answer the client's
 * interactive questions are added; the rest is the panel's own text.
 */
export const AGENTS = {
  copilot: {
    shell: (command) => ({ name: 'bash', arguments: { command, description: DESCRIPTION } }),
    headless: (command, prompt = PROMPT) => {
      assert.match(lastLine(command), /^copilot( --reasoning-effort \S+)?( --available-tools=bash)?$/);
      return `${command} -p ${shellQuote(prompt)} --allow-tool ${shellQuote(prompt === PROMPT ? 'shell(printf)' : 'shell(python3)')}`;
    },
  },
  opencode: {
    config: '.config/opencode/opencode.json',
    shell: (command) => ({ name: 'shell', arguments: { command } }),
    headless: (command, prompt = PROMPT) => {
      assert.equal(lastLine(command), 'opencode --standalone');
      return withLastLine(command, `opencode run --standalone --auto --format json ${shellQuote(prompt)}`);
    },
  },
  pi: {
    config: '.pi/agent/models.json',
    shell: (command) => ({ name: 'bash', arguments: { command } }),
    headless: (command, prompt = PROMPT) => {
      assert.match(lastLine(command), /^pi --provider tokedex /);
      return `${command} --mode json -p ${shellQuote(prompt)}`;
    },
  },
  'grok-build': {
    config: '.grok/config.toml',
    shell: (command) => ({ name: 'Shell', arguments: { command } }),
    headless: (command, prompt = PROMPT) => {
      const launch = lastLine(command);
      assert.match(launch, /^grok(?: |$)/);
      return withLastLine(command, `${launch} -p ${shellQuote(prompt)} --always-approve --output-format json`);
    },
  },
  'kimi-code': {
    config: '.kimi-code/config.toml',
    shell: (command) => ({ name: 'Bash', arguments: { command, description: DESCRIPTION } }),
    headless: (command, prompt = PROMPT) => {
      assert.equal(lastLine(command), 'kimi');
      return withLastLine(command, `kimi -p ${shellQuote(prompt)} --output-format stream-json`);
    },
  },
  'mistral-vibe': {
    config: '.vibe/config.toml',
    shell: (command) => ({ name: 'bash', arguments: { command } }),
    headless: (command, prompt = PROMPT) => {
      assert.equal(lastLine(command), 'vibe');
      return withLastLine(command, `vibe -p ${shellQuote(prompt)} --auto-approve --output json`);
    },
  },
  'deepseek-harness': {
    config: '.dsh/tokedex.patch.yml',
    shell: (command) => ({ name: 'bash', arguments: { command, description: DESCRIPTION } }),
    headless: (command, prompt = PROMPT) => {
      // The panel launches the web app through npx at the pinned release; the headless app is the same package.
      const launch = /^npx @deepseek-ai\/dsh@(?<version>\S+) web (?<patch>--patch \S+)$/.exec(lastLine(command));
      assert.ok(launch, 'the generated command starts the DeepSeek Harness web app with the saved patch');
      assert.equal(launch.groups.version, pins['deepseek-harness'].version, 'the generated command names the pinned release');
      return withLastLine(command, `dsh headless ${launch.groups.patch} --approval-policy never --permission-mode workspace-write --json ${shellQuote(prompt)}`);
    },
  },
  mirror: {
    config: '.mirror/tokedex-models.json',
    // What Mirror asks once on first start: acknowledge its usage notice and trust the folder.
    files: (work) => ({ '.mirror/config.json': JSON.stringify({ usage_warning_acknowledged: true, analytics_notice_shown: true, trusted_directories: [work] }) }),
    shell: (command) => ({ name: 'bash', arguments: { command } }),
    headless: (command, prompt = PROMPT) => {
      assert.match(command, /\bmirror \\\n/);
      return `${command} \\\n  --approval-mode bypass exec ${shellQuote(prompt)}`;
    },
  },
  cline: {
    shell: (command) => ({ name: 'run_commands', arguments: { commands: [command] } }),
    // Cline ends a task with its own tool; a text answer makes it ask again.
    finish: { name: 'submit_and_exit', arguments: { summary: `${FINAL_ANSWER}: the command printed ${TOOL_OUTPUT}.`, verified: true } },
    headless: (command, prompt = PROMPT) => {
      assert.match(lastLine(command), /^cline( --thinking \S+| --data-dir ~\/\.cline\/tokedex -P openai-codex)?$/);
      return `${command} --json ${shellQuote(prompt)}`;
    },
  },
};

// Structured output separates the final reply from tool results and intermediate messages.
export const clients = {
  ...AGENTS,
  copilot: {
    ...AGENTS.copilot,
    headless: (command, prompt) => AGENTS.copilot.headless(command, prompt) + ' --output-format json',
  },
  'grok-build': {
    ...AGENTS['grok-build'],
    headless: (command, prompt) => AGENTS['grok-build'].headless(command, prompt).replace('--output-format json', '--output-format stream-json'),
    // Grok's tool inventory depends on the configured model.
    shell: (command, tools) => tools.includes('run_terminal_command')
      ? { name: 'run_terminal_command', arguments: { command, description: 'Run the proof program' } }
      : AGENTS['grok-build'].shell(command),
  },
  codex: {
    config: '.codex/config.toml',
    shell: (command, tools) => ({ name: tools.includes('exec_command') ? 'exec_command' : 'functions.exec', arguments: { cmd: command } }),
    headless: (command, prompt) => withLastLine(command, [
      shellQuote(process.env.CODEX_BIN ?? 'codex'), '-a never -s workspace-write', ...CODEX_NONINTERACTIVE_ARGS.map(shellQuote),
      'exec --json --skip-git-repo-check', shellQuote(prompt),
    ].join(' ')),
  },
  'claude-code': {
    config: '.claude/settings.json',
    files: () => ({ '.claude/.claude.json': '{"hasCompletedOnboarding":true}' }),
    shell: (command) => ({ name: 'Bash', arguments: { command } }),
    headless: (command, prompt) => command.replace(/^claude\b/m, shellQuote(process.env.CLAUDE_BIN ?? 'claude')) +
      ` --print ${shellQuote(prompt)} --output-format json --allowedTools 'Bash(python3 *)' --permission-mode dontAsk --no-session-persistence`,
  },
};

export async function clientCommand(agent, client, setup, root, work, prompt = PROMPT) {
  const config = setup.methods.find((method) => method.kind === 'config');
  const configPath = agent === 'copilot' && config ? '.copilot/tokedex-providers.json' : client.config;
  if (configPath !== undefined) {
    assert.ok(config?.where.includes(`~/${configPath}`), `the generated config is saved at ~/${configPath}`);
    await mkdir(dirname(join(root, configPath)), { recursive: true });
    await writeFile(join(root, configPath), [config.text, client.configPatch].filter(Boolean).join('\n'));
  }
  for (const [file, text] of Object.entries(client.files?.(work) ?? {})) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
  const cli = agentSetupPresentation(setup, null).tabs.find((tab) => tab.kind === 'cli');
  return client.headless(cli.methods.find((method) => method.kind === 'command').text, prompt);
}

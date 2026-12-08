// How to point a coding agent at this gateway, for each harness the dashboard
// offers: a prompt the agent runs to set itself up, a command, a config file
// or the settings to enter. Home's quick start, its "Connect your coding
// agent" section and a key's Connect tab all show these.
//
// A prompt never holds the key: it tells the agent to read it from
// `TOKEDEX_API_KEY`, so the key stays out of the agent's conversation. A
// command or config holds the key only while the page does (a key just made,
// shown once), and the page shows it masked; otherwise it reads
// `TOKEDEX_API_KEY` where the harness can, or names a placeholder.
//
// Every harness that can send its own headers tags its requests
// `agent:<id>` (`x-tokedex-tags`), so a trace says which agent made it and the
// quick start can tell an agent's request from its own curl.

import { CLIENT_DIALECTS, catalogueCandidates, preferredCodingAgentModel, type CatalogueClientProfile, type CatalogueModelRow, type ClientApi, type ModelCandidate } from './model-choice.js';

/** What a snippet or config names when no model is callable on its API yet: plainly a placeholder. */
export const MODEL_PLACEHOLDER = '<model>';

/** Where a config that cannot read the environment asks for the key, when the page does not hold it. */
export const KEY_PLACEHOLDER = '<your Tokedex key>';

/** The variable every setup reads the key from. */
export const KEY_VARIABLE = 'TOKEDEX_API_KEY';

/** The request header the gateway records tags from. */
export const TAGS_HEADER = 'x-tokedex-tags';

/** A value as one single-quoted shell word: nothing in it is expanded. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A key as the page shows it until someone asks to see it. */
export function maskKey(token: string): string {
  return `${token.slice(0, 17)}…`;
}

export const CODING_AGENTS = ['claude-code', 'codex', 'copilot', 'cursor', 'opencode', 'pi', 'grok-build', 'kimi-code', 'mistral-vibe', 'deepseek-harness', 'mirror', 'cline'] as const;

export type CodingAgentId = (typeof CODING_AGENTS)[number];

/** The harnesses offered first, as tabs; the rest are under More tools. */
export const PRIMARY_CODING_AGENTS: readonly CodingAgentId[] = ['claude-code', 'codex', 'copilot', 'cursor', 'opencode', 'pi', 'grok-build'];

export const CODING_AGENT_LABELS: Readonly<Record<CodingAgentId, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  copilot: 'Copilot',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  pi: 'Pi',
  'grok-build': 'Grok Build',
  'kimi-code': 'Kimi Code',
  'mistral-vibe': 'Mistral Vibe',
  'deepseek-harness': 'DeepSeek Harness',
  mirror: 'Mirror',
  cline: 'Cline',
};

/** The client API each harness calls, so each names a model it can reach. */
export const CODING_AGENT_APIS: Readonly<Record<CodingAgentId, ClientApi>> = {
  'claude-code': 'messages',
  codex: 'responses',
  copilot: 'chat',
  cursor: 'chat',
  opencode: 'chat',
  pi: 'chat',
  'grok-build': 'responses',
  'kimi-code': 'responses',
  'mistral-vibe': 'responses',
  'deepseek-harness': 'chat',
  mirror: 'responses',
  cline: 'chat',
};

const API_NAMES: Readonly<Record<ClientApi, string>> = {
  chat: 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  messages: 'Anthropic Messages',
};

/** The tag a harness's requests carry. */
export function agentTag(id: CodingAgentId): string {
  return `agent:${id}`;
}

/** Whether an origin is one only this machine or this network can reach. */
export function privateOrigin(origin: string): boolean {
  let host: string;
  try {
    host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1') return true;
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) return /^(fc|fd)[0-9a-f]{2}:/i.test(host);
  const [a, b] = octets as [number, number, number, number];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

export type SetupMethodKind = 'prompt' | 'command' | 'config' | 'settings' | 'desktop';

export const SETUP_METHOD_LABELS: Readonly<Record<SetupMethodKind, string>> = {
  prompt: 'Prompt',
  command: 'Command',
  config: 'Config file',
  settings: 'Settings',
  desktop: 'Desktop app',
};

export interface SetupMethod {
  readonly kind: SetupMethodKind;
  /** Its tab, where the kind alone does not say which: Copilot's VS Code settings and its CLI command. */
  readonly label?: string;
  /** Where the text goes, in a few words. */
  readonly where: string;
  /** Steps after saving or running the snippet. */
  readonly steps?: readonly string[];
  /** Help for an existing or unsuccessful setup. */
  readonly troubleshooting?: readonly string[];
  readonly language: 'text' | 'shell' | 'toml' | 'json' | 'yaml';
  /** What Copy copies: the key itself while the page holds it. */
  readonly text: string;
  /** What the page shows until someone asks to see the key. */
  readonly masked: string;
  readonly containsSecret: boolean;
}

export interface AgentSetup {
  readonly id: CodingAgentId;
  readonly label: string;
  readonly api: ClientApi;
  /** Whether its requests carry `agentTag(id)`. */
  readonly tagged: boolean;
  /** The prompt first where there is one: the quickest way in. */
  readonly methods: readonly SetupMethod[];
  /** Said beside it: a limit of this harness with this gateway. */
  readonly note: string | null;
}

export interface AgentSetupContext {
  /** The gateway's own origin, as the browser sees it. */
  readonly origin: string;
  /** The model each API's setups name, or null where none is callable there yet. */
  readonly models: Readonly<Record<ClientApi, string | null>>;
  /** The key, while the page holds it: commands and configs carry it; a prompt never does. */
  readonly token: string | null;
  /** Controls from the gateway's compiled catalogue, never guessed from a model's name. */
  readonly catalogue?: readonly CatalogueModelRow[];
}

/** A client-oriented tab containing all its setup steps. */
export interface AgentSetupTab {
  readonly kind: 'prompt' | 'cli' | 'desktop';
  readonly label: string;
  readonly methods: readonly SetupMethod[];
}

/** Official references for the client configuration fields used below. */
export const CODING_AGENT_DOCS: Readonly<Record<CodingAgentId, readonly { readonly label: string; readonly url: string }[]>> = {
  'claude-code': [
    { label: 'Claude gateway setup', url: 'https://code.claude.com/docs/en/llm-gateway-connect' },
    { label: 'Claude desktop setup', url: 'https://claude.com/docs/third-party/claude-desktop/in-app-configuration' },
    { label: 'Claude desktop configuration', url: 'https://claude.com/docs/third-party/claude-desktop/configuration' },
  ],
  codex: [
    { label: 'Codex gateway setup', url: 'https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway?gateway-auth=api-key' },
    { label: 'Codex configuration', url: 'https://developers.openai.com/codex/config-reference/' },
    { label: 'Windows environment', url: 'https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/setx' },
    { label: 'macOS launch environment', url: 'https://github.com/apple-oss-distributions/launchd/blob/main/man/launchctl.1' },
  ],
  copilot: [
    { label: 'Copilot CLI configuration', url: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference' },
    { label: 'VS Code custom models', url: 'https://code.visualstudio.com/docs/agent-customization/language-models' },
  ],
  cursor: [{ label: 'Cursor editor gateway settings', url: 'https://forum.cursor.com/t/how-to-adjust-settings-for-custom-added-models/173253/21' }],
  opencode: [{ label: 'OpenCode providers', url: 'https://opencode.ai/docs/providers' }, { label: 'OpenCode configuration', url: 'https://opencode.ai/docs/config' }, { label: 'OpenCode desktop', url: 'https://opencode.ai/docs/#desktop' }, { label: 'OpenCode background service', url: 'https://opencode.ai/docs/cli/#background-service' }],
  pi: [{ label: 'Pi custom models', url: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md' }],
  'grok-build': [{ label: 'Grok Build custom models', url: 'https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/11-custom-models.md' },
    { label: 'Grok Build settings', url: 'https://docs.x.ai/build/settings/reference' }],
  'kimi-code': [{ label: 'Kimi environment variables', url: 'https://moonshotai.github.io/kimi-code/en/configuration/env-vars.html' },
    { label: 'Kimi configuration', url: 'https://moonshotai.github.io/kimi-code/en/configuration/config-files.html' }],
  'mistral-vibe': [{ label: 'Vibe configuration', url: 'https://docs.mistral.ai/vibe/code/cli/configuration-reference' }],
  'deepseek-harness': [{ label: 'DeepSeek Harness setup', url: 'https://github.com/deepseek-ai/deepseek-harness' },
    { label: 'DeepSeek profile configuration', url: 'https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md' },
    { label: 'DeepSeek desktop', url: 'https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md' },
    { label: 'DeepSeek custom providers', url: 'https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm-pi-ai/README.md' }],
  mirror: [{ label: 'Mirror providers and CLI', url: 'https://github.com/reflection-oss/mirror/blob/main/mirror-cli/README.md' }],
  cline: [{ label: 'Cline CLI', url: 'https://docs.cline.bot/cli/cli-reference' },
    { label: 'Cline OpenAI-compatible providers', url: 'https://docs.cline.bot/provider-config/openai-compatible' }],
};

// The Codex CLI's background server reads config.toml once, so a provider added later is unknown to it.
const CODEX_SERVER_RESTART = 'codex app-server daemon restart';

/** Group setup steps by client and show Codex's shared config once. */
export function agentSetupPresentation(setup: AgentSetup, token: string | null): {
  readonly sharedConfig?: SetupMethod;
  readonly tabs: readonly AgentSetupTab[];
} {
  const find = (kind: SetupMethodKind) => setup.methods.find((method) => method.kind === kind);
  const config = find('config');
  const command = find('command');
  const desktop = find('desktop') ?? find('settings');
  const sharedConfig = setup.id === 'codex' ? config : undefined;
  const keyExport = (value: string) => value === KEY_PLACEHOLDER
    ? `export ${KEY_VARIABLE}="\${${KEY_VARIABLE}:-${KEY_PLACEHOLDER}}"`
    : `export ${KEY_VARIABLE}=${shellQuote(value)}`;
  const withKey = (method: SetupMethod): SetupMethod => {
    // Existing commands that embed the key already have their own masked form.
    if (token !== null && method.containsSecret) return method;
    const prefix = keyExport(token ?? KEY_PLACEHOLDER) + '\n';
    return { ...method, text: prefix + method.text,
      masked: keyExport(token === null ? KEY_PLACEHOLDER : maskKey(token)) + '\n' + method.masked,
      containsSecret: token !== null };
  };
  let cliMethods: SetupMethod[] = [];
  let desktopMethods: SetupMethod[] = desktop === undefined ? [] : [desktop];
  if (setup.id === 'codex') {
    cliMethods = [withKey(plain('command', 'After saving the shared config, quit Codex and run in your terminal. The first command makes the Codex CLI\'s background server read the new provider.', 'shell', `${CODEX_SERVER_RESTART}\ncodex`))];
    desktopMethods = [{
      ...withKey(plain('command', 'macOS — save the shared config and fully quit Codex, then run in Terminal.', 'shell',
        `launchctl setenv ${KEY_VARIABLE} "$${KEY_VARIABLE}"\nopen -a Codex`)),
      steps: ['Open a new chat. Repeat this command after signing out of macOS.',
        'Windows — add TOKEDEX_API_KEY under Edit environment variables for your account, then fully quit and reopen Codex.'],
    }];
  } else if (setup.id === 'claude-code') {
    // --settings supplies the same controls without requiring a second manual file edit.
    cliMethods = command === undefined ? [] : [withKey(command)];
    desktopMethods = [desktop, config].filter((method): method is SetupMethod => method !== undefined);
  } else {
    cliMethods = config === undefined ? [] : [config];
    if (command !== undefined) cliMethods.push(withKey(command));
    else {
      const launches: Partial<Record<CodingAgentId, string>> = { opencode: 'opencode --standalone', 'grok-build': 'grok', 'mistral-vibe': 'vibe' };
      const launch = launches[setup.id];
      if (launch !== undefined) cliMethods.push(withKey(plain('command', 'After saving the config, run in your terminal.', 'shell', launch)));
    }
  }
  if (setup.id === 'opencode' && config !== undefined) {
    desktopMethods = [config, {
      ...withKey(plain('command', 'macOS — fully quit OpenCode, then run in Terminal.', 'shell',
        `launchctl setenv ${KEY_VARIABLE} "$${KEY_VARIABLE}"\nopencode service restart\nopen -a OpenCode`)),
      steps: ['Open your project and choose the configured Tokedex model. On other platforms, make TOKEDEX_API_KEY available to the desktop process before launching.'],
    }];
  }
  if (setup.id === 'deepseek-harness' && config !== undefined) {
    desktopMethods = [{ ...config,
      where: 'Fully quit DeepSeek Harness. Merge this patch into ~/.dsh/profiles/desktop/cordis.patch.yml, keeping other plugin entries.',
    }, withKey(plain('command', 'macOS — run in Terminal, then reopen DeepSeek Harness.', 'shell',
      `launchctl setenv ${KEY_VARIABLE} "$${KEY_VARIABLE}"`))];
  }
  const docs = CODING_AGENT_DOCS[setup.id].map(({ url }) => url);
  // Fallback prompts use only non-secret methods. Settings-only clients never need a key in chat.
  const fallback = [
    `Set up ${setup.label} for my Tokedex gateway.`,
    `Read the key locally from ${KEY_VARIABLE}. Never print it or put it in chat.`,
    'Inspect existing configuration and preserve unrelated settings. Follow the official documentation below.',
    ...setup.methods.flatMap((method) => [method.where, method.containsSecret ? method.masked.split(maskKey(token ?? KEY_PLACEHOLDER)).join(`<the value of ${KEY_VARIABLE}>`) : method.text]),
    'Verify a model request and tool result, then confirm the request in gateway Observability.',
  ].join('\n');
  const originalPrompt = find('prompt');
  const prompt = plain('prompt', 'Paste into a coding agent on this computer.', 'text', [
    ...(originalPrompt?.text.includes('ask me whether') === true || desktopMethods.length === 0 || cliMethods.length === 0 ? [] : ['Before making changes, ask whether to configure the CLI, desktop app, or both. Wait for my answer.']),
    originalPrompt?.text ?? fallback,
    ...(setup.id !== 'codex' && setup.id !== 'claude-code' ? desktopMethods.flatMap((method) => [method.where, method.containsSecret ? method.masked.split(maskKey(token ?? KEY_PLACEHOLDER)).join(`<the value of ${KEY_VARIABLE}>`) : method.text]) : []),
    '', 'Documentation', 'https://tokedex.artificialanalysis.ai/gateway/coding-agents', ...docs,
  ].join('\n'));
  return {
    ...(sharedConfig === undefined ? {} : { sharedConfig }),
    tabs: [
      { kind: 'prompt', label: 'Prompt', methods: [prompt] },
      ...(cliMethods.length === 0 ? [] : [{ kind: 'cli' as const, label: 'CLI', methods: cliMethods }]),
      ...(desktopMethods.length === 0 ? [] : [{ kind: 'desktop' as const, label: 'Desktop app', methods: desktopMethods }]),
    ],
  };
}

/** These clients can use Responses when Chat cannot retain the model's reasoning. */
export function codingAgentApis(id: CodingAgentId): readonly ClientApi[] {
  if (id === 'kimi-code') return ['responses', 'messages'];
  if (id === 'grok-build' || id === 'mirror') return ['responses', 'chat'];
  return id === 'pi' || id === 'opencode' || id === 'deepseek-harness' ? ['chat', 'responses'] : [CODING_AGENT_APIS[id]];
}

function agentFidelityMode(id: CodingAgentId, profile?: CatalogueClientProfile): 'strict' | 'best_effort' {
  return (id === 'codex' || id === 'claude-code') && profile?.fidelityModes.includes('best_effort') ? 'best_effort' : 'strict';
}

function compatibleAgentApi(id: CodingAgentId, row: CatalogueModelRow | undefined, api: ClientApi): boolean {
  const profile = row?.clientProfiles?.[CLIENT_DIALECTS[api]];
  // Without an explicit thinking effort Copilot CLI sends frequency_penalty and
  // presence_penalty, which the gateway's Chat ingress does not support.
  if (id === 'copilot' && row !== undefined && thinkingEffort(profile?.reasoningEfforts ?? []) === undefined) return false;
  if (profile === undefined) return row === undefined || (id !== 'codex' && row.clientDialects.includes(CLIENT_DIALECTS[api]));
  // Codex declares function-tool namespaces in its first Responses request.
  if (id === 'codex' && !profile.toolNamespaceModes?.includes(agentFidelityMode(id, profile))) return false;
  if (thinkingEffort(profile.reasoningEfforts) !== undefined && thinkingEffort(agentThinkingEfforts(id, profile.reasoningEfforts)) === undefined) return false;
  const providers = profile.providerDialectIds;
  // Chat and Messages cannot express store:false; a translated Responses provider would
  // receive an omitted store field, whose upstream default stores the response.
  if (api !== 'responses' && providers.includes(CLIENT_DIALECTS.responses)) return false;
  // These Pi-based Responses adapters add an automatic reasoning summary; translated
  // routes do not offer that control. Their Chat setup can retain effort without it.
  if ((id === 'pi' || id === 'deepseek-harness') && api === 'responses' && thinkingEffort(profile.reasoningEfforts) !== undefined
    && providers.some((dialect) => dialect !== CLIENT_DIALECTS.responses)) return false;
  if ((id === 'copilot' || id === 'cline') && thinkingEffort(profile.reasoningEfforts) === undefined
    && thinkingEffort(row?.clientProfiles?.[CLIENT_DIALECTS.responses]?.reasoningEfforts ?? []) !== undefined) return false;
  if (id === 'kimi-code') return providers.length === 1 && providers[0] === CLIENT_DIALECTS[api];
  if (id === 'grok-build' || id === 'mirror') return providers.length > 0 && providers.every((dialect) => api === 'chat' ? dialect === CLIENT_DIALECTS.chat : dialect !== CLIENT_DIALECTS.chat);
  return true;
}

/** Omit routes on which the generated client setup sends unsupported request fields. */
export function codingAgentSupportsModel(id: CodingAgentId, row: CatalogueModelRow): boolean {
  return codingAgentApis(id).some((api) => row.clientDialects.includes(CLIENT_DIALECTS[api]) && compatibleAgentApi(id, row, api));
}

/** Why an agent has no setup for a key that may call no model on the APIs the agent speaks, and how to give it one. */
export function agentNoAuthorizedModel(id: CodingAgentId): string {
  const label = CODING_AGENT_LABELS[id];
  const apis = codingAgentApis(id).map((api) => API_NAMES[api]).join(' or ');
  return `${label} calls ${apis}, and this key may call no model there that ${label} supports. Allow this key a model on ${apis}, or choose another agent, such as Pi or OpenCode.`;
}

/** The authorized models an agent's setup runs, on every API the agent speaks, in gateway order. */
export function agentModelCandidates(id: CodingAgentId, rows: readonly CatalogueModelRow[], allowed: readonly string[] | null): readonly ModelCandidate[] {
  const compatible = rows.filter((row) => codingAgentSupportsModel(id, row));
  return [...new Map(codingAgentApis(id).flatMap((api) => catalogueCandidates(compatible, api, allowed)).map((candidate) => [candidate.id, candidate])).values()];
}

/**
 * The model each API's setup names for one agent, the same in a new key's
 * dialog and on its Connect tab. The agent's own API chooses across every API
 * the agent speaks, so a model on another of its APIs comes before one its
 * setup cannot run. `chosen` keeps a person's pick while it is still a candidate.
 */
export function agentSetupModels(
  id: CodingAgentId,
  rows: readonly CatalogueModelRow[],
  allowed: readonly string[] | null,
  { chosen = {}, desktop = false }: { readonly chosen?: Partial<Record<ClientApi, string>>; readonly desktop?: boolean } = {},
): Record<ClientApi, string | null> {
  const compatible = rows.filter((row) => codingAgentSupportsModel(id, row));
  const union = agentModelCandidates(id, rows, allowed);
  const modelFor = (api: ClientApi): string | null => {
    const list = api === CODING_AGENT_APIS[id] ? union : catalogueCandidates(compatible, api, allowed);
    const picked = chosen[api];
    if (picked !== undefined && list.some((candidate) => candidate.id === picked)) return picked;
    // Claude desktop recognizes IDs that include a Claude model name. Prefer those over router aliases.
    const desktopClaude = id === 'claude-code' && desktop && api === 'messages';
    return (desktopClaude ? preferredCodingAgentModel(id, list.filter((candidate) => /claude-(?:haiku|sonnet|opus)-/i.test(candidate.id))) : null)
      ?? preferredCodingAgentModel(id, list);
  };
  return { chat: modelFor('chat'), messages: modelFor('messages'), responses: modelFor('responses') };
}

const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Client parser limits; model effort support still comes entirely from the catalogue. */
function agentThinkingEfforts(id: CodingAgentId, efforts: readonly string[]): readonly string[] {
  return efforts.filter((effort) => effort !== 'none'
    && (id !== 'cline' || ['low', 'medium', 'high', 'xhigh'].includes(effort))
    && ((id !== 'claude-code' && id !== 'mirror') || effort !== 'minimal'));
}

/** Prefer a moderate admitted effort; a narrower catalogue always wins over this preference. */
function thinkingEffort(efforts: readonly string[]): string | undefined {
  return ['medium', 'high', 'low', 'minimal', 'xhigh', 'max'].find((effort) => efforts.includes(effort));
}

/** A method whose text holds no key. */
function plain(kind: SetupMethodKind, where: string, language: SetupMethod['language'], text: string): SetupMethod {
  return { kind, where, language, text, masked: text, containsSecret: false };
}

/**
 * A method whose text holds the key while the page does: `quote` writes it
 * into the text, and the page shows it masked. Without a token, `fallback`
 * stands in its place.
 */
function keyed(kind: SetupMethodKind, where: string, language: SetupMethod['language'], token: string | null, quote: (key: string) => string, fallback: string, render: (key: string) => string): SetupMethod {
  if (token === null) return plain(kind, where, language, render(fallback));
  return { kind, where, language, text: render(quote(token)), masked: render(quote(maskKey(token))), containsSecret: true };
}

/** `export TOKEDEX_API_KEY=…` ahead of a command that reads it, while the page holds the key. */
function exportingKey(token: string | null, command: string): (key: string) => string {
  return (key) => (token === null ? command : `export ${KEY_VARIABLE}=${key}\n${command}`);
}

const ENV_KEY = `"$${KEY_VARIABLE}"`;

/**
 * The prompt that has an agent set a harness up: what to write where, with
 * the key read from the environment and never shown, then a check that the
 * gateway takes the key.
 */
function setupPrompt({ label, base, api, model, steps, finish, desktop }: {
  readonly label: string;
  readonly base: string;
  readonly api: ClientApi;
  readonly model: string;
  readonly steps: readonly { readonly text: string; readonly language: string; readonly snippet: string }[];
  readonly finish: string;
  readonly desktop?: { readonly instructions: string; readonly language: string; readonly snippet: string; readonly docs: readonly string[] };
}): string {
  const lines = [
    `Set up ${label} on this computer to use my Tokedex gateway.`,
    '',
    `- Gateway: ${base}`,
    `- API: ${API_NAMES[api]}`,
    `- Model: ${model}`,
    `- Key: in the ${KEY_VARIABLE} environment variable. Never print, echo or repeat its value, here or in anything you show me. If it is not set, stop and ask me to export it in my shell profile first.`,
    '',
  ];
  steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${desktop === undefined ? '' : 'Shared configuration for the selected clients. '}${step.text}`, '', '```' + step.language, step.snippet, '```', '');
  });
  if (desktop !== undefined) {
    lines.splice(2, 0, 'Before changing anything, ask me whether to configure the desktop app, the CLI, or both. Wait for my answer and configure only the selected clients.', '', 'Inspect my operating system, installed client versions, active profiles, existing logins and configuration. Back up files before editing and preserve unrelated settings. Ask before interrupting running work or changing login state.', '');
    lines.push('', 'Desktop setup, only if selected', desktop.instructions, '', ...(steps.some((step) => step.snippet === desktop.snippet) ? [] : ['```' + desktop.language, desktop.snippet, '```', '']),
      'Resolve the key placeholder locally from TOKEDEX_API_KEY. Never print the key or ask me to paste it into chat.',
      'Verify each selected client with a real model request and a shell command that prints gateway-ok. Check displayed tool output and the final answer, then confirm the selected model and agent tag in gateway Observability. Report anything you could not verify.',
      '', 'Documentation', 'https://tokedex.artificialanalysis.ai/gateway/coding-agents', ...desktop.docs);
  }
  lines.push(
    `${steps.length + 1}. Check that the gateway takes the key: \`curl -sS -o /dev/null -w '%{http_code}\\n' ${base}/v1/models -H "Authorization: Bearer $${KEY_VARIABLE}"\` should print 200.`,
    `${steps.length + 2}. ${finish}`,
  );
  return lines.join('\n');
}

/** A model id as a config's own name for it (OpenCode's model key, Grok Build's model table), which must not hold a slash. */
function slug(model: string): string {
  return model.replace(/[^A-Za-z0-9._-]+/g, '-');
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** Each harness's setup for this gateway, in the order the dashboard offers them. */
export function agentSetups(context: AgentSetupContext): readonly AgentSetup[] {
  return CODING_AGENTS.map((id) => agentSetup(id, context));
}

/** One harness's setup for this gateway. */
export function agentSetup(id: CodingAgentId, { origin, models, token, catalogue }: AgentSetupContext): AgentSetup {
  const base = origin.replace(/\/+$/, '');
  const defaultApi = CODING_AGENT_APIS[id];
  const selectedApi = models[defaultApi] === null ? codingAgentApis(id).find((candidate) => models[candidate] !== null) ?? defaultApi : defaultApi;
  const model = models[selectedApi] ?? MODEL_PLACEHOLDER;
  const row = catalogue?.find((candidate) => candidate.id === model);
  const profiles = row?.clientProfiles;
  const compatibleApis = codingAgentApis(id).filter((candidate) => compatibleAgentApi(id, row, candidate));
  const api = compatibleApis.find((candidate) => thinkingEffort(agentThinkingEfforts(id, profiles?.[CLIENT_DIALECTS[candidate]]?.reasoningEfforts ?? [])) !== undefined)
    ?? compatibleApis.find((candidate) => row?.clientDialects.includes(CLIENT_DIALECTS[candidate])) ?? selectedApi;
  const profile = profiles?.[CLIENT_DIALECTS[api]];
  const efforts = agentThinkingEfforts(id, profile?.reasoningEfforts ?? []);
  const effort = thinkingEffort(efforts);
  const label = CODING_AGENT_LABELS[id];
  const tag = agentTag(id);
  const fidelity = agentFidelityMode(id, profile);
  const headers = { [TAGS_HEADER]: tag, ...(fidelity === 'strict' ? {} : { 'x-tokedex-fidelity-policy': fidelity }) };
  const thinking = effort === undefined
    ? 'This route does not advertise a supported thinking effort. Choose another model or agent to set an explicit effort.'
    : row?.kind === 'custom'
      ? `Thinking starts at ${effort}. The gateway can send ${efforts.join(', ')}. The provider model may reject some levels.`
      : `Thinking starts at ${effort}. Supported efforts: ${efforts.join(', ')}.`;
  const setup = (tagged: boolean, methods: readonly SetupMethod[], note: string | null = null): AgentSetup => ({ id, label, api, tagged, methods, note });
  const promptWhere = `Paste into ${label}, or any coding agent on this computer: it sets ${label} up for you`;
  // A read catalogue, even an empty one, that offers this key no model the agent runs gets a refusal,
  // never a config naming a placeholder. Without a catalogue the setup names one to fill in.
  if (catalogue !== undefined && models[selectedApi] === null) {
    return setup(false, [plain('settings', 'Choose another model or agent', 'text', agentNoAuthorizedModel(id))]);
  }
  if (row !== undefined && !codingAgentSupportsModel(id, row)) {
    const reason = id === 'copilot' && effort === undefined
      ? 'Copilot CLI requires an explicit thinking effort to omit unsupported frequency_penalty and presence_penalty fields. This model does not advertise a supported effort on Chat Completions.'
      : id === 'codex' ? 'Codex requires support for tool namespaces and compatible thinking settings on OpenAI Responses.'
        : `${label} has no supported setup that preserves this model’s thinking and stateless requests through the gateway.`;
    return setup(false, [plain('settings', 'Choose another model or agent', 'text', `${reason} Choose another listed model, or use Pi or OpenCode for ${model}.`)]);
  }
  switch (id) {
    case 'claude-code': {
      // True for native Claude and MiniMax: Claude Code ignores false for the Claude models it knows, and on 2.1.280 false sends thinking disabled, which Opus 5.5 refuses. Translated Groups need false, or strict refuses adaptive thinking.
      const alwaysThinkingEnabled = effort !== undefined && profile?.reasoningModes.includes('adaptive') === true;
      const env = (authToken: string) => ({
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_AUTH_TOKEN: authToken,
        // The gateway rejects conflicting bearer and x-api-key credentials.
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_CUSTOM_HEADERS: Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\n'),
        // Claude Code's beta request fields (deferred tools) are refused here, which costs it a failed request a session.
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        // Prompt caching stays on: Claude models take its cache breakpoints and bill
        // cached reads, and other models drop them at best effort and cache on their own.
        // Omitting this lets Claude send its default effort even when thinking is disabled.
        CLAUDE_CODE_EFFORT_LEVEL: effort ?? 'auto',
        ...(profile?.maxOutputTokens === undefined ? {} : { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(profile.maxOutputTokens) }),
      });
      // Saved env settings override shell exports. Supply the complete connection
      // at CLI precedence, expanding the gateway token's JSON-safe alphabet only.
      const commandSettings = shellQuote(json({ env: env('$ANTHROPIC_AUTH_TOKEN'), alwaysThinkingEnabled }))
        .replace('$ANTHROPIC_AUTH_TOKEN', '\'"$ANTHROPIC_AUTH_TOKEN"\'');
      const desktopProfile = (authToken: string) => json({
        inferenceProvider: 'gateway', inferenceGatewayBaseUrl: base,
        inferenceCredentialKind: 'static', inferenceGatewayApiKey: authToken,
        inferenceGatewayAuthScheme: 'bearer', inferenceCustomHeaders: headers,
        inferenceModels: [{ name: model }],
        ...(effort === undefined ? {} : { defaultModelEffort: effort }),
      });
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          desktop: {
            instructions: 'Enable Developer Mode under Help → Troubleshooting, then open Developer → Configure Third-Party Inference. Import the profile below with the key resolved locally. Test the connection, apply changes and relaunch when ready. Also merge the request-control settings into ~/.claude/settings.json for local Code sessions. Inspect saved local environments for overrides. Use the Code tab. Auto mode requires a supported session model and an allowed classifier model listed in inferenceModels.',
            language: 'json',
            snippet: desktopProfile('<the value of TOKEDEX_API_KEY>'),
            docs: ['https://code.claude.com/docs/en/llm-gateway', 'https://claude.com/docs/third-party/claude-desktop/in-app-configuration', 'https://claude.com/docs/third-party/claude-desktop/configuration', 'https://code.claude.com/docs/en/desktop#environment-variables-in-local-sessions'],
          },
          steps: [{
            text: `Merge these entries into the "env" object of ~/.claude/settings.json, creating the file if it does not exist and keeping every other setting. Set ANTHROPIC_AUTH_TOKEN to the value of $${KEY_VARIABLE} with a command that does not show it, never by typing the key.`,
            language: 'json',
            snippet: json({ env: env(`<the value of ${KEY_VARIABLE}>`), alwaysThinkingEnabled }),
          }],
          finish: `For a selected CLI setup, tell me to restart Claude Code. In the new session, /status shows ${base} as the base URL. Ask it to run a command that prints gateway-ok, then confirm its request appears in the gateway's Observability with the selected model and agent:claude-code tag. The models check only verifies the key. For the desktop app, follow the desktop setup above. ${thinking}`,
        })),
        keyed('command', 'Run in your terminal. These settings override saved connection settings for this session.', 'shell', token, shellQuote, ENV_KEY, (authToken) =>
          [
            `export ANTHROPIC_AUTH_TOKEN=${authToken}`,
            `claude --settings ${commandSettings}`,
          ].join('\n'),
        ),
        keyed('config', 'Merge into ~/.claude/settings.json, keeping other settings. These are request controls for local Code sessions.', 'json', token, (value) => value, KEY_PLACEHOLDER, (authToken) => json({ env: env(authToken), alwaysThinkingEnabled })),
        { ...keyed('desktop', 'In Claude, enable Developer Mode under Help → Troubleshooting. Open Developer → Configure Third-Party Inference and import this JSON.', 'json', token, (value) => value, KEY_PLACEHOLDER, desktopProfile),
          steps: [
            'Enter your gateway key if the profile has a placeholder. Test the connection, apply the changes, and relaunch Claude.',
            'Merge the settings below into ~/.claude/settings.json for local Code sessions, keeping other settings.',
            'Start a local session in the Code tab and ask it to run printf gateway-ok.',
          ],
          troubleshooting: [
            'If Claude rejects the model ID, choose a Claude model in the gateway model picker.',
            'Auto mode needs a supported session model and a classifier model the key can call. See the setup guide below.',
            'To return to your Claude account, sign out of third-party inference, choose Sign in with Claude.ai, and relaunch.',
          ],
        },
      ]);
    }
    case 'codex': {
      // Let Codex resolve model instructions from its own catalogue.
      const reasoningSummary = ['auto', 'concise', 'detailed'].find((value) => profile?.reasoningSummaries?.includes(value)) ?? 'none';
      const effortSetup = effort === undefined
        ? 'Remove model_reasoning_effort and plan_mode_reasoning_effort from your existing config and any active profile before using this route. It accepts requests without an effort setting.'
        : `Replace existing model_reasoning_effort and plan_mode_reasoning_effort values in your config and any active profile with ${effort}.`;
      const defaultInstructionsSetup = 'Remove any model_catalog_json and model_instructions_file overrides from the config and active profile used for this connection so Codex loads its bundled instructions.';
      const providerSetup = 'Replace the complete [model_providers.tokedex] section, including child tables. With env_key, remove any existing auth, aws or experimental_bearer_token settings from that provider.';
      const contextWindow = profile?.contextWindowTokens;
      const modelSettings = [
        'model_provider = "tokedex"',
        ...(contextWindow === undefined ? [] : [`model_context_window = ${contextWindow}`]),
        ...(effort === undefined ? [] : [
          `model_reasoning_effort = ${JSON.stringify(effort)}`,
          `plan_mode_reasoning_effort = ${JSON.stringify(effort)}`,
        ]),
        `model_reasoning_summary = ${JSON.stringify(reasoningSummary)}`,
        'web_search = "disabled"',
      ];
      const providerSettings = [
        'name = "Tokedex"',
        `base_url = ${JSON.stringify(`${base}/v1`)}`,
        `env_key = "${KEY_VARIABLE}"`,
        'wire_api = "responses"',
        'requires_openai_auth = false',
        `http_headers = { ${Object.entries(headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(', ')} }`,
      ];
      const toml = [
        `model = ${JSON.stringify(model)}`,
        ...modelSettings,
        '',
        '[model_providers.tokedex]',
        ...providerSettings,
      ].join('\n');
      const overrides = [
        ...modelSettings.map((setting) => setting.replace(' = ', '=')),
        `model_providers.tokedex={ ${providerSettings.join(', ')} }`,
      ];
      const troubleshooting = [defaultInstructionsSetup, providerSetup, effortSetup];
      const command = [`codex -m ${shellQuote(model)}`, ...overrides.map((override) => `  -c ${shellQuote(override)}`)].join(' \\\n');
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          desktop: {
            instructions: 'Use the shared config.toml settings above for desktop. macOS reads ~/.codex/config.toml and Windows reads %USERPROFILE%/.codex/config.toml. Keep env_key. On macOS, export TOKEDEX_API_KEY securely, then run launchctl setenv TOKEDEX_API_KEY "$TOKEDEX_API_KEY" before launching from the Dock. On Windows, set the user environment variable. Fully quit and reopen Codex, then start a new local chat. Models absent from the picker can be selected in config.toml. Never replace Codex’s bundled instructions.',
            language: 'toml',
            snippet: toml,
            docs: ['https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway?gateway-auth=api-key', 'https://developers.openai.com/codex/config-reference/'],
          },
          steps: [{
            text: `Merge this into ~/.codex/config.toml, creating it if needed. Set the top-level values before any table heading, and replace matching values in any active profile. ${defaultInstructionsSetup} ${providerSetup} ${effortSetup} Codex reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'toml',
            snippet: toml,
          }],
          finish: `For a selected CLI setup, tell me to quit Codex, run ${CODEX_SERVER_RESTART}, then start Codex from a shell where ${KEY_VARIABLE} is set. The Codex CLI's background server keeps the providers it read at startup, so without that command Codex reports that the tokedex provider is no longer configured. Leave the command to me, since it restarts the server a Codex session runs on. Ask it to run a command that prints gateway-ok, then confirm its request appears in the gateway's Observability with the selected model and agent:codex tag. The models check only verifies the key. For the desktop app, follow the desktop setup above to supply its credential. ${thinking}${effort === undefined ? '' : ' Change model_reasoning_effort in this file to another supported level.'}`,
        })),
        { ...keyed('command', token === null
          ? `Set ${KEY_VARIABLE} to your gateway key, then run this in the same terminal.`
          : 'Run this in a terminal with Codex installed.', 'shell', token, shellQuote, '', exportingKey(token, command)), troubleshooting },
        { ...plain('config', 'Shared CLI and desktop config — merge into ~/.codex/config.toml (Windows: %USERPROFILE%/.codex/config.toml). Put model settings before the first table and replace matching entries.', 'toml', toml), troubleshooting },
        {
          ...plain('desktop', 'Merge these settings into ~/.codex/config.toml (macOS) or %USERPROFILE%/.codex/config.toml (Windows). Put model settings before the first table.', 'toml', toml),
          steps: [
            `macOS: export ${KEY_VARIABLE} in Terminal, then run launchctl setenv ${KEY_VARIABLE} "$${KEY_VARIABLE}" before opening Codex from the Dock. Repeat after signing out of macOS.`,
            `Windows: add ${KEY_VARIABLE} with your gateway key in Edit environment variables for your account.`,
            'Fully quit and reopen Codex. In a new chat, ask it to run printf gateway-ok.',
          ],
          troubleshooting: [...troubleshooting, 'If a model is absent from the app’s picker, use the model set in config.toml.'],
        },
      ]);
    }
    case 'copilot':
      return setup(true, [
        {
          // Only the model: VS Code stores the key it asks for under a name it generates and
          // writes that name into the entry's apiKey, so a whole entry pasted over it loses the key.
          ...plain('settings', 'In VS Code: run Chat: Manage Language Models, then Add Models → Custom Endpoint, choose Chat Completions and paste your key when asked. In the chatLanguageModels.json it opens, keep the apiKey VS Code wrote and make the entry\'s model match this. Agent mode lists a model only with toolCalling on; if it does not appear in the picker, restart VS Code.', 'json', json({
            id: model,
            name: model,
            url: `${base}/v1/chat/completions`,
            toolCalling: true,
            vision: false,
            // The model's own maximum, so thinking does not cut the reply short; 128000 when the
            // catalogue states none.
            maxOutputTokens: profile?.maxOutputTokens ?? 128000,
            ...(profile?.contextWindowTokens === undefined
              ? { maxInputTokens: '<enter the model input limit in tokens>' }
              : { contextWindow: profile.contextWindowTokens }),
            ...(effort === undefined ? {} : {
              thinking: true,
              supportsReasoningEffort: efforts,
              reasoningEffortFormat: 'chat-completions',
            }),
            requestHeaders: { [TAGS_HEADER]: tag },
          })),
          label: 'VS Code',
        },
        {
          ...keyed('command', 'In a terminal: starts Copilot CLI with these settings, with no GitHub sign-in. Add the first lines to your shell profile to keep them.', 'shell', token, shellQuote, ENV_KEY, (bearer) =>
            [
              `export COPILOT_PROVIDER_BASE_URL=${base}/v1`,
              `export COPILOT_PROVIDER_BEARER_TOKEN=${bearer}`,
              `export COPILOT_MODEL=${shellQuote(model)}`,
              `export COPILOT_PROVIDER_HEADERS=${shellQuote(`${TAGS_HEADER}: ${tag}`)}`,
              `copilot${effort === undefined ? '' : ` --reasoning-effort ${effort}`}`,
            ].join('\n'),
          ),
          label: 'Copilot CLI',
        },
      ], profile?.contextWindowTokens === undefined ? 'Replace maxInputTokens with the model’s input limit before saving.' : null);
    case 'cursor':
      return setup(false, [
        plain('settings', 'In the Cursor editor, open Settings → Models → API Keys.', 'text', [`OpenAI API key: your Tokedex key (tokedex_ik_…)`, 'Use OpenAI API Key: on', `Override OpenAI Base URL: ${base}/v1`, `Add model: ${model}`].join('\n')),
      ], `${privateOrigin(base)
        ? 'Cursor cannot reach this address. Use a public HTTPS gateway URL with the Cursor editor.'
        : 'Use these settings in the Cursor editor with a public HTTPS gateway URL.'}`);
    case 'opencode': {
      const key = slug(model);
      const config = json({
        $schema: 'https://opencode.ai/config.json',
        model: `tokedex/${key}`,
        providers: {
          'tokedex': {
            name: 'Tokedex',
            env: [KEY_VARIABLE],
            package: api === 'responses' ? '@opencode/ai/providers/openai-compatible/responses' : '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: `${base}/v1` },
            headers: { [TAGS_HEADER]: tag },
            ...(api === 'responses' ? { body: { store: false } } : {}),
            models: { [key]: {
              modelID: model, name: model,
              ...(effort === undefined ? {} : {
                settings: { reasoningEffort: effort },
                capabilities: { reasoning: { supported: true, effort: efforts } },
              }),
              ...(profile?.contextWindowTokens === undefined ? {} : { limit: { context: profile.contextWindowTokens, ...(profile.maxOutputTokens === undefined ? {} : { output: profile.maxOutputTokens }) } }),
            } },
          },
        },
      });
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Merge the "tokedex" entry into "providers" and set "model" in ~/.config/opencode/opencode.json, creating it if needed and keeping everything else. OpenCode reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'json',
            snippet: config,
          }],
          finish: `Tell me to restart OpenCode 2 (@opencode/cli) from a shell where ${KEY_VARIABLE} is set. ${thinking} Use the model's variants to change effort.`,
        })),
        plain('config', 'In ~/.config/opencode/opencode.json, or opencode.json in your project', 'json', config),
      ], 'Requires OpenCode 2 (@opencode/cli).');
    }
    case 'pi': {
      const config = json({
        $schema: 'https://pi.dev/schemas/models.schema.json',
        providers: {
          'tokedex': {
            name: 'Tokedex',
            baseUrl: `${base}/v1`,
            api: api === 'responses' ? 'openai-responses' : 'openai-completions',
            apiKey: `$${KEY_VARIABLE}`,
            headers: { [TAGS_HEADER]: tag },
            ...(api === 'chat' ? { compat: { supportsStore: false, supportsReasoningEffort: true, thinkingFormat: 'openai' } } : {}),
            models: [{
              id: model, name: model, reasoning: effort !== undefined,
              ...(effort === undefined ? {} : { thinkingLevelMap: Object.fromEntries(THINKING_LEVELS.map((level) => [level, efforts.includes(level) ? level : null])) }),
              ...(profile?.contextWindowTokens === undefined ? {} : { contextWindow: profile.contextWindowTokens }),
              ...(profile?.maxOutputTokens === undefined ? {} : { maxTokens: profile.maxOutputTokens }),
            }],
          },
        },
      });
      const command = `pi --provider tokedex --model ${shellQuote(model)}${effort === undefined ? '' : ` --thinking ${effort}`}`;
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Merge the "tokedex" entry into "providers" in ~/.pi/agent/models.json, creating it if needed and keeping everything else. Pi reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'json',
            snippet: config,
          }],
          finish: `Tell me to start Pi with \`${command}\` from a shell where ${KEY_VARIABLE} is set. ${thinking} Use /thinking to change the level and save its startup default.`,
        })),
        plain('config', 'In ~/.pi/agent/models.json', 'json', config),
        keyed('command', 'In a terminal, once the config file is in place', 'shell', token, shellQuote, '', exportingKey(token, command)),
      ]);
    }
    case 'grok-build': {
      const key = slug(model);
      // Grok Build titles sessions and describes images with helper models of its own; left on xAI's,
      // it would send them this gateway's key. Each is pinned to the gateway's model.
      const toml = [
        '[models]',
        `default = ${JSON.stringify(key)}`,
        `session_summary = ${JSON.stringify(key)}`,
        `image_description = ${JSON.stringify(key)}`,
        ...(effort === undefined ? [] : [`default_reasoning_effort = ${JSON.stringify(effort)}`]),
        '',
        `[model.${JSON.stringify(key)}]`,
        `model = ${JSON.stringify(model)}`,
        'name = "Tokedex"',
        `base_url = ${JSON.stringify(`${base}/v1`)}`,
        `api_backend = ${JSON.stringify(api === 'responses' ? 'responses' : 'chat_completions')}`,
        'reasoning_summary = "none"',
        ...(effort === undefined ? [] : [`reasoning_efforts = ${JSON.stringify(efforts)}`]),
        `env_key = "${KEY_VARIABLE}"`,
        `extra_headers = { "${TAGS_HEADER}" = "${tag}" }`,
      ].join('\n');
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Merge this into ~/.grok/config.toml (the user file: a project's .grok/config.toml cannot set models), creating it if needed: set default, session_summary and image_description under [models], and add or replace the [model.${JSON.stringify(key)}] table, keeping everything else. Grok Build reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'toml',
            snippet: toml,
          }],
          finish: `Tell me to restart Grok Build from a shell where ${KEY_VARIABLE} is set. ${thinking}`,
        })),
        plain('config', 'In ~/.grok/config.toml', 'toml', toml),
      ]);
    }
    case 'kimi-code': {
      const config = ['[thinking]', `enabled = ${effort !== undefined}`, ...(effort === undefined ? [] : [`effort = ${JSON.stringify(effort)}`])].join('\n');
      const command = (apiKey: string) => [
        `export KIMI_MODEL_PROVIDER_TYPE=${api === 'messages' ? 'anthropic' : 'openai_responses'}`,
        `export KIMI_MODEL_BASE_URL=${base}${api === 'messages' ? '' : '/v1'}`,
        `export KIMI_MODEL_API_KEY=${apiKey}`,
        `export KIMI_MODEL_NAME=${shellQuote(model)}`,
        `export KIMI_CODE_CUSTOM_HEADERS=${shellQuote(`${TAGS_HEADER}: ${tag}`)}`,
        ...(effort === undefined ? [] : ['export KIMI_MODEL_CAPABILITIES=thinking']),
        'kimi',
      ].join('\n');
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [
            { text: 'Merge this thinking section into ~/.kimi-code/config.toml, creating it if needed and keeping other settings.', language: 'toml', snippet: config },
            { text: 'Add these export lines to my shell profile, then show me the launch command. Keep the key as an environment reference.', language: 'shell', snippet: command(ENV_KEY) },
          ],
          finish: `Tell me to start Kimi Code from a new shell where ${KEY_VARIABLE} is set. ${thinking}`,
        })),
        plain('config', 'Merge into ~/.kimi-code/config.toml before starting Kimi Code', 'toml', config),
        keyed('command', 'After saving the config above, run in your terminal. Add the export lines to your shell profile to keep them.', 'shell', token, shellQuote, ENV_KEY, command),
      ]);
    }
    case 'mistral-vibe': {
      const alias = slug(model);
      const toml = [
        `active_model = ${JSON.stringify(alias)}`,
        '',
        '[[providers]]',
        // Not "mistral": that name brings Mistral's own sign-in and streaming defaults.
        'name = "tokedex"',
        `api_base = ${JSON.stringify(`${base}/v1`)}`,
        `api_key_env_var = "${KEY_VARIABLE}"`,
        'api_style = "openai-responses"',
        'backend = "generic"',
        `extra_headers = { "${TAGS_HEADER}" = "${tag}" }`,
        '',
        '[[models]]',
        `name = ${JSON.stringify(model)}`,
        'provider = "tokedex"',
        `alias = ${JSON.stringify(alias)}`,
        ...(effort === undefined ? [] : [`thinking = ${JSON.stringify(effort)}`]),
      ].join('\n');
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Merge this into ~/.vibe/config.toml, creating it if needed: set active_model, and add the tokedex [[providers]] entry and its [[models]] entry, replacing any earlier tokedex ones and keeping everything else. Mistral Vibe reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'toml',
            snippet: toml,
          }],
          finish: `Tell me to restart Mistral Vibe (vibe) from a shell where ${KEY_VARIABLE} is set. ${thinking}`,
        })),
        plain('config', 'In ~/.vibe/config.toml', 'toml', toml),
      ], 'Requires Mistral Vibe 3.1.2 or later.');
    }
    case 'deepseek-harness': {
      // Use the custom OpenAI adapter: the native Messages adapter adds provider-specific
      // caching and eager-tool fields that translated models do not necessarily accept.
      const yaml = [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      tokedex:',
        `        api: ${api === 'responses' ? 'openai-responses' : 'openai-completions'}`,
        `        baseURL: ${JSON.stringify(`${base}/v1`)}`,
        ...(api === 'responses' ? [] : [
          '        compat:',
          '          supportsStore: false',
          '          supportsReasoningEffort: true',
          '          thinkingFormat: openai',
        ]),
        `        apiKeyEnv: ${KEY_VARIABLE}`,
        '        headers:',
        `          ${TAGS_HEADER}: ${JSON.stringify(tag)}`,
        '        models:',
        `          - id: ${JSON.stringify(model)}`,
        ...(profile?.contextWindowTokens === undefined ? [] : [`            contextWindow: ${profile.contextWindowTokens}`]),
        ...(profile?.maxOutputTokens === undefined ? [] : [`            maxTokens: ${profile.maxOutputTokens}`]),
        `            reasoningEfforts: ${effort === undefined ? 'false' : JSON.stringify(Object.fromEntries(efforts.map((value) => [value, value])))}`,
        '- id: agent-default-model',
        '  config:',
        '    provider: tokedex',
        `    model: ${JSON.stringify(model)}`,
        ...(effort === undefined ? [] : [`    reasoningEffort: ${effort}`]),
      ].join('\n');
      const file = '~/.dsh/tokedex.patch.yml';
      const command = `npx @deepseek-ai/dsh@0.2.2-rc.1 web --patch ${file}`;
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Write this to ${file}, creating the folder if needed. DeepSeek Harness reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'yaml',
            snippet: yaml,
          }],
          finish: `Tell me to start DeepSeek Harness with \`${command}\` from a shell with Node.js 24.9 or newer and ${KEY_VARIABLE} set. ${thinking}`,
        })),
        plain('config', `Save as ${file}`, 'yaml', yaml),
        keyed('command', 'In a terminal, once the file is saved', 'shell', token, shellQuote, '', exportingKey(token, command)),
      ], 'Requires Node.js 24.9 or newer. This patch replaces custom providers saved in the Web UI.');
    }
    case 'mirror':
      return setup(false, [
        // Mirror reads Responses credentials from OpenAI's environment variable.
        keyed('command', 'In a terminal: starts Mirror on this gateway', 'shell', token, shellQuote, ENV_KEY, (apiKey) =>
          [`${api === 'responses' ? 'OPENAI' : 'OPENROUTER'}_API_KEY=${apiKey} mirror`, `  --api ${api === 'responses' ? 'openai-responses' : 'openai-chat-completions'}`, `  --base-url ${base}/v1`, `  --model ${shellQuote(model)}`, ...(effort === undefined ? [] : [`  --reasoning-effort ${effort}`])].join(' \\\n'),
        ),
      ]);
    case 'cline': {
      // Native Responses lacks a store:false control in this client; use its stateless Chat adapter.
      const command = (apiKey: string) => `cline auth -p openai -k ${apiKey} -b ${base}/v1 -m ${shellQuote(model)}`;
      const launch = `cline${effort === undefined ? '' : ` --thinking ${effort}`}`;
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Point the Cline CLI at the gateway with this command, which reads the key from ${KEY_VARIABLE} without showing it. If the cline command is missing, ask me before installing it (npm install -g cline).`,
            language: 'shell',
            snippet: command(ENV_KEY),
          }],
          finish: `Tell me to run \`${launch}\` in a project to start. ${thinking}`,
        })),
        plain('settings', 'In VS Code: Cline → Settings → API Configuration', 'text', [
          'API Provider: OpenAI Compatible',
          `Base URL: ${base}/v1`,
          'OpenAI Compatible API Key: your Tokedex key (tokedex_ik_…)',
          `Model ID: ${model}`,
          `Custom Headers: add ${TAGS_HEADER} with the value ${tag}`,
          ...(effort === undefined
            ? profile?.reasoningEfforts.includes('none') ? ['Reasoning Effort: none (this route has no positive thinking effort)'] : []
            : [`Reasoning Effort: ${effort} (choose this explicitly; Default does not enable it)`]),
        ].join('\n')),
        keyed('command', 'In a terminal, in your project: configures Cline and starts it with the selected thinking effort', 'shell', token, shellQuote, ENV_KEY, (apiKey) => `${command(apiKey)}\n${launch}`),
      ]);
    }
  }
}

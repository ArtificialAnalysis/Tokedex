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

export const CODING_AGENTS = ['claude-code', 'codex', 'copilot', 'cursor', 'opencode', 'pi', 'grok-build', 'kimi-code', 'mistral-vibe', 'deepseek-harness', 'mirror', 'cline', 'stirrup'] as const;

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
  stirrup: 'Stirrup',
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
  stirrup: 'responses',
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
  /** The manual settings are a template. The prompt must first find an automatic alternative. */
  readonly requiresExplicitToolChoice?: true;
  /** Said beside it: a limit of this harness with this gateway. */
  readonly note: string | null;
}

export interface AgentSetupContext {
  /** Omission selects best effort. A client without a policy setting cannot request strict. */
  readonly fidelity?: 'strict' | 'best_effort';
  readonly codexSearchMode?: 'cached' | 'disabled';
  /** The gateway's own origin, as the browser sees it. */
  readonly origin: string;
  /** The model each API's setups name, or null where none is callable there yet. */
  readonly models: Readonly<Record<ClientApi, string | null>>;
  /** The key, while the page holds it: commands and configs carry it; a prompt never does. */
  readonly token: string | null;
  /** Controls from the gateway's compiled catalogue, never guessed from a model's name. */
  readonly catalogue?: readonly CatalogueModelRow[];
  /** The public model IDs the setup's key may call. */
  readonly allowedModels?: readonly string[] | null;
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
  stirrup: [{ label: 'Stirrup clients and tools', url: 'https://stirrup.artificialanalysis.ai' }],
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
    ? `export ${KEY_VARIABLE}="\${${KEY_VARIABLE}:?Set ${KEY_VARIABLE} first}"`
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
    ...(!setup.requiresExplicitToolChoice && setup.id !== 'codex' && setup.id !== 'claude-code' ? desktopMethods.flatMap((method) => [method.where, method.containsSecret ? method.masked.split(maskKey(token ?? KEY_PLACEHOLDER)).join(`<the value of ${KEY_VARIABLE}>`) : method.text]) : []),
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
  // Kimi Code's Responses adapter replays an empty reasoning summary; its Messages adapter keeps the thinking.
  if (id === 'kimi-code') return ['messages', 'responses', 'chat'];
  if (id === 'copilot') return ['chat', 'messages'];
  if (id === 'grok-build' || id === 'mirror' || id === 'stirrup') return ['responses', 'chat'];
  if (id === 'pi') return ['chat', 'responses', 'messages'];
  return id === 'opencode' || id === 'deepseek-harness' || id === 'cline' ? ['chat', 'responses'] : [CODING_AGENT_APIS[id]];
}

// Providers count the requested output against the context window, so an output cap leaves
// half the window for the prompt. Use the client's fallback only when the window is known.
function outputCap(profile: CatalogueClientProfile | undefined, fallback?: number): number | undefined {
  const max = profile?.maxOutputTokens ?? fallback;
  const context = profile?.contextWindowTokens;
  return max === undefined || context === undefined ? profile?.maxOutputTokens : Math.min(max, Math.floor(context / 2));
}

// A model router supplies its ranked effort when the client leaves it unset.
// Explicit thinking also requests a summary on these clients’ Responses adapters.
function usesRankedEffort(id: CodingAgentId, row: CatalogueModelRow | undefined, api: ClientApi): boolean {
  if (id === 'copilot') return api === 'messages' && row?.kind === 'model-group' && !row.clientDialects.includes(CLIENT_DIALECTS.chat);
  const profile = row?.clientProfiles?.[CLIENT_DIALECTS.responses];
  if (api !== 'responses' || row?.kind !== 'model-group' || !profile) return false;
  const hasChat = row.clientDialects.includes(CLIENT_DIALECTS.chat);
  if (id === 'cline') {
    const chatEfforts = setupEfforts(row.clientProfiles?.[CLIENT_DIALECTS.chat]);
    // Cline sends store:false without an explicit effort. The router ranks
    // each native Responses or translated Chat candidate independently.
    return (!hasChat || lacksSupportedEffort(id, chatEfforts))
      && profile.providerDialectIds.length > 0 && profile.providerDialectIds.every((dialect) =>
        dialect === CLIENT_DIALECTS.chat || dialect === CLIENT_DIALECTS.responses);
  }
  return id === 'deepseek-harness' && !hasChat && thinkingEffort(setupEfforts(profile)) !== undefined
    && profile.providerDialectIds.some((dialect) => dialect !== CLIENT_DIALECTS.responses);
}

// Cline sends neither an effort nor a thinking toggle by default. On a
// named native Chat model that accepts only max for thinking, leave the
// choice to the provider. Never translate max into a lower effort or none.
function clineProviderDefault(row: CatalogueModelRow | undefined, api: ClientApi): boolean {
  const profile = row?.clientProfiles?.[CLIENT_DIALECTS.chat];
  if (api !== 'chat' || row?.kind !== 'group' || !profile?.providerDialectIds.length) return false;
  const efforts = setupEfforts(profile);
  return profile.providerDialectIds.every((dialect) => dialect === CLIENT_DIALECTS.chat)
    && efforts.includes('max') && efforts.every(effort => effort === 'none' || effort === 'max');
}

function compatibleAgentApi(id: CodingAgentId, row: CatalogueModelRow | undefined, api: ClientApi, purpose: 'run' | 'guide' = 'run'): boolean {
  const profile = row?.clientProfiles?.[CLIENT_DIALECTS[api]];
  if (profile?.functionTools === false) return false;
  // Both clients declare multiple tools even for a single shell command.
  if (profile?.maxToolDefinitions === 1 && (purpose === 'run' || id === 'mistral-vibe' || id === 'codex' || id === 'stirrup')) return false;
  // Preserve the existing picker, including Codex's exclusion. A setup guide alone never establishes support.
  if (profile?.requiresExplicitToolChoice && (purpose === 'run' || id === 'codex')) return false;
  if (id === 'copilot' && api === 'messages') return usesRankedEffort(id, row, api);
  if (id === 'cline' && api === 'responses') return usesRankedEffort(id, row, api);
  // Pi's Messages adapter can express a ranked effort as adaptive thinking
  // when the router has no Chat API and Responses cannot carry summary:auto.
  if (id === 'pi' && api === 'messages') {
    const responses = row?.clientProfiles?.[CLIENT_DIALECTS.responses];
    return row?.kind === 'model-group' && !row.clientDialects.includes(CLIENT_DIALECTS.chat)
      && !!responses && !compatibleAgentApi(id, row, 'responses', purpose)
      && !!profile?.providerDialectIds.length && profile.providerDialectIds.every((dialect) => dialect === CLIENT_DIALECTS.chat)
      && thinkingEffort(setupEfforts(profile)) !== undefined;
  }
  // Kimi Chat always sends a cache key. Use its native reasoning replay on default-only
  // routers whose serving members all accept that key.
  if (id === 'kimi-code' && api === 'chat') return row?.kind === 'model-group' && profile?.supportsScopedChatCaching === true
    && setupEfforts(profile).length === 0 && row.clientProfiles?.[CLIENT_DIALECTS.messages] !== undefined && setupEfforts(row.clientProfiles[CLIENT_DIALECTS.messages]).length === 0;
  if (profile === undefined) return row === undefined || (id !== 'codex' && row.clientDialects.includes(CLIENT_DIALECTS[api]));
  // A strict-only operation can also honour an exact request at best effort.
  if (id === 'codex' && !profile.toolNamespaceModes?.includes(profile.fidelityModes.includes('best_effort') ? 'best_effort' : 'strict')) return false;
  // With thinking off, Kimi sends an explicit disabled request on Messages. A router
  // without a ranked effort only accepts the default, which Kimi leaves unset on Responses.
  if (id === 'kimi-code' && api === 'messages' && row?.kind === 'model-group' && setupEfforts(profile).length === 0) return false;
  if (usesRankedEffort(id, row, api)) return true;
  if (id === 'cline' && clineProviderDefault(row, api)) return true;
  if (lacksSupportedEffort(id, setupEfforts(profile))) return false;
  const providers = profile.providerDialectIds;
  // These Pi-based Responses adapters add an automatic reasoning summary; translated
  // routes do not offer that control. Their Chat setup can retain effort without it.
  if ((id === 'pi' || id === 'deepseek-harness') && api === 'responses' && thinkingEffort(setupEfforts(profile)) !== undefined
    && providers.some((dialect) => dialect !== CLIENT_DIALECTS.responses)) return false;
  if (id === 'cline' && thinkingEffort(setupEfforts(profile)) === undefined
    && thinkingEffort(setupEfforts(row?.clientProfiles?.[CLIENT_DIALECTS.responses])) !== undefined) return false;
  return true;
}

// Kimi Code, Grok Build and Mirror run on a translated route, but prefer the API their providers speak.
function nativeAgentApi(id: CodingAgentId, profile: CatalogueClientProfile | undefined, api: ClientApi): boolean {
  const providers = profile?.providerDialectIds ?? [];
  if (id === 'kimi-code') {
    // With thinking enabled, Kimi's Responses adapter also requests an automatic reasoning summary.
    if (api === 'responses' && thinkingEffort(setupEfforts(profile)) !== undefined && !profile?.reasoningSummaries?.includes('auto')) return false;
    return providers.length === 1 && providers[0] === CLIENT_DIALECTS[api];
  }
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

function hasAgentGuide(id: CodingAgentId, row: CatalogueModelRow): boolean {
  return codingAgentApis(id).some((api) => row.clientDialects.includes(CLIENT_DIALECTS[api]) && compatibleAgentApi(id, row, api, 'guide'));
}

/** Authorized models with setup instructions on an API the agent speaks, in gateway order. */
export function agentModelCandidates(id: CodingAgentId, rows: readonly CatalogueModelRow[], allowed: readonly string[] | null): readonly ModelCandidate[] {
  const compatible = rows.filter((row) => hasAgentGuide(id, row));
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
  const compatible = rows.filter((row) => hasAgentGuide(id, row));
  const union = agentModelCandidates(id, rows, allowed);
  const modelFor = (api: ClientApi): string | null => {
    const list = api === CODING_AGENT_APIS[id] ? union : catalogueCandidates(compatible, api, allowed);
    const picked = chosen[api];
    if (picked !== undefined && list.some((candidate) => candidate.id === picked)) return picked;
    if (id === 'codex' && api === 'responses') {
      const search = new Map(compatible.map((row) => [row.id, row.codexSearch]));
      for (const mode of ['native', 'translated', 'cached', 'cached-translated', 'disabled', undefined] as const) {
        const preferred = preferredCodingAgentModel(id, list.filter((candidate) => search.get(candidate.id) === mode));
        if (preferred !== null) return preferred;
      }
    }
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

/**
 * The efforts every member of a route admits: a setup that sends one keeps
 * failover to every member. The Group may offer more, each reaching only the
 * members that admit it, and `agentSetupEfforts` may default to one of them.
 */
function setupEfforts(profile: CatalogueClientProfile | undefined): readonly string[] {
  return profile?.sharedReasoningEfforts ?? profile?.reasoningEfforts ?? [];
}

/**
 * The efforts an agent's setup offers, its default first by `thinkingEffort`.
 * Where members fixed at max leave max as the only shared pick, the default
 * comes from what the other members the key reaches share, if that offers the
 * agent one. That default reaches only those members: a call at it never
 * fails over to a member fixed at max.
 */
function agentSetupEfforts(id: CodingAgentId, profile: CatalogueClientProfile | undefined): readonly string[] {
  const shared = agentThinkingEfforts(id, setupEfforts(profile));
  if (thinkingEffort(shared) !== 'max' || profile?.setupReasoningEfforts === undefined) return shared;
  const others = agentThinkingEfforts(id, profile.setupReasoningEfforts);
  return thinkingEffort(others) === undefined ? shared : others;
}

// The gateway checks the same request the copied configuration selects.
export function codexSetupControls(profile: CatalogueClientProfile | undefined) {
  return {
    fidelity: 'best_effort' as const,
    effort: thinkingEffort(agentSetupEfforts('codex', profile)),
    reasoningSummary: ['auto', 'concise', 'detailed'].find((value) => profile?.reasoningSummaries?.includes(value)) ?? 'none',
  };
}

function lacksSupportedEffort(id: CodingAgentId, efforts: readonly string[]): boolean {
  return thinkingEffort(efforts) !== undefined && thinkingEffort(agentThinkingEfforts(id, efforts)) === undefined;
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

/** A slash-free local picker key. Percent-encoding also escapes literal percent signs in model IDs. */
function modelConfigKey(model: string): string {
  return encodeURIComponent(model);
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** Each harness's setup for this gateway, in the order the dashboard offers them. */
export function agentSetups(context: AgentSetupContext): readonly AgentSetup[] {
  return CODING_AGENTS.map((id) => agentSetup(id, context));
}

/** Choose once for Connect and for the ordinary client checks. */
export function agentConnection(id: CodingAgentId, { models, catalogue, fidelity }: Pick<AgentSetupContext, 'models' | 'catalogue' | 'fidelity'>) {
  const defaultApi = CODING_AGENT_APIS[id];
  const selectedApi = models[defaultApi] === null ? codingAgentApis(id).find((candidate) => models[candidate] !== null) ?? defaultApi : defaultApi;
  const selectedModel = models[selectedApi] ?? MODEL_PLACEHOLDER;
  const row = catalogue?.find((candidate) => candidate.id === selectedModel);
  const profiles = row?.clientProfiles;
  const guideApis = codingAgentApis(id).filter((candidate) => compatibleAgentApi(id, row, candidate, 'guide'));
  const automatic = guideApis.filter((candidate) => compatibleAgentApi(id, row, candidate));
  const servedApis = automatic.length > 0 ? automatic : guideApis;
  const nativeApis = servedApis.filter((candidate) => row?.clientDialects.includes(CLIENT_DIALECTS[candidate]) && nativeAgentApi(id, profiles?.[CLIENT_DIALECTS[candidate]], candidate));
  const compatibleApis = nativeApis.length > 0 ? nativeApis : servedApis;
  const api = compatibleApis.find((candidate) => thinkingEffort(agentThinkingEfforts(id, setupEfforts(profiles?.[CLIENT_DIALECTS[candidate]]))) !== undefined)
    ?? compatibleApis.find((candidate) => row?.clientDialects.includes(CLIENT_DIALECTS[candidate])) ?? selectedApi;
  const explicitOnly = profiles?.[CLIENT_DIALECTS[api]]?.requiresExplicitToolChoice === true;
  // The guide is a template until the user has a model that works with the agent's normal tools.
  const model = explicitOnly ? MODEL_PLACEHOLDER : selectedModel;
  const profile = explicitOnly ? undefined : profiles?.[CLIENT_DIALECTS[api]];
  const singleTool = profile?.maxToolDefinitions === 1;
  const rankedEffort = usesRankedEffort(id, row, api);
  const efforts = rankedEffort ? [] : agentSetupEfforts(id, profile);
  const effort = thinkingEffort(efforts);
  return { selectedApi, selectedModel, row, profiles, api, explicitOnly, model, profile, singleTool, rankedEffort, efforts, effort, fidelity: fidelity ?? 'best_effort' as const };
}

/** One harness's setup for this gateway. */
export function agentSetup(id: CodingAgentId, context: AgentSetupContext): AgentSetup {
  const { origin, models, token, catalogue, allowedModels } = context;
  const base = origin.replace(/\/+$/, '');
  const { selectedApi, selectedModel, row, profiles, api, explicitOnly, model, profile, singleTool, rankedEffort, efforts, effort, fidelity } = agentConnection(id, context);
  const label = CODING_AGENT_LABELS[id];
  const tag = agentTag(id);
  const sendPolicy = context.fidelity !== undefined || id === 'codex' || id === 'claude-code';
  const headers = { [TAGS_HEADER]: tag, ...(sendPolicy ? { 'x-tokedex-fidelity-policy': fidelity } : {}) };
  const entries = Object.entries(headers);
  const headerLines = entries.map(([name, value]) => `${name}: ${value}`).join('\n');
  const tomlHeaders = entries.map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(', ');
  const providerDefault = id === 'cline' && clineProviderDefault(row, api);
  const thinking = providerDefault ? 'Leave reasoning at Default. Cline cannot select max, so the provider decides whether to use reasoning.'
    : rankedEffort ? 'The model router selects its ranked reasoning effort for each request.' : effort === undefined
    ? 'This route does not advertise a supported thinking effort. Choose another model or agent to set an explicit effort.'
    : row?.kind === 'custom'
      ? `Thinking starts at ${effort}. The gateway can send ${efforts.join(', ')}. The provider model may reject some levels.`
      : `Thinking starts at ${effort}. Supported efforts: ${efforts.join(', ')}.`;
  const promptWhere = `Paste into ${label}, or any coding agent on this computer: it sets ${label} up for you`;
  const setup = (tagged: boolean, methods: readonly SetupMethod[], note: string | null = null): AgentSetup => {
    if (!explicitOnly || row === undefined || !hasAgentGuide(id, row)) return { id, label, api, tagged, methods, note };
    const reason = `${label} needs automatic tool selection. ${selectedModel} requires an explicit choice.`;
    const alternative = catalogue?.find((candidate) => (allowedModels == null || allowedModels.includes(candidate.id))
      && candidate.clientDialects.includes(CLIENT_DIALECTS[api]) && compatibleAgentApi(id, candidate, api));
    const prompt = plain('prompt', promptWhere, 'text', [
      `Help me set up ${label} with my Tokedex gateway at ${base}.`,
      reason,
      `Read ${KEY_VARIABLE} locally. Never print it or ask me to paste it into chat.`,
      `Before editing anything, check ${base}/v1/models with that key. Check automatic tool selection on ${API_NAMES[api]} before recommending a model. Listing a model alone does not prove support.`,
      ...(alternative === undefined ? [] : [`Connect lists ${alternative.id} as a possible alternative. Confirm it is still available to this key.`]),
      'Ask me to approve a compatible model. If none is available, explain which access I need and leave my settings unchanged.',
      'Use the approved model’s own configuration. Never save a placeholder or force a tool call.',
      'After approval, follow the gateway and client guides below. Preserve unrelated settings, tools and approval rules. Verify a tool result and a final answer.',
    ].join('\n'));
    return {
      id, label, api, tagged, requiresExplicitToolChoice: true, methods: [prompt, ...methods.filter((method) => method.kind !== 'prompt')],
      note: `${label} needs automatic tool selection. Choose another model before applying the template or copy the prompt for help.`,
    };
  };
  // Keep the existing refusal for keys with no setup guide on the agent’s APIs.
  if (catalogue !== undefined && (models[selectedApi] === null || (row !== undefined && !hasAgentGuide(id, row)))) {
    const rows = row === undefined ? catalogue.filter((candidate) => allowedModels == null || allowedModels.includes(candidate.id)) : [row];
    const availableProfiles = rows.flatMap((candidate) => codingAgentApis(id)
      .filter((api) => candidate.clientDialects.includes(CLIENT_DIALECTS[api]))
      .map((api) => candidate.clientProfiles?.[CLIENT_DIALECTS[api]]));
    if (availableProfiles.some((profile) => profile?.requiresExplicitToolChoice)
      && availableProfiles.every((profile) => profile?.functionTools === false || profile?.requiresExplicitToolChoice)) {
      return setup(false, [plain('settings', 'Choose another model', 'text',
        `${label} needs automatic tool selection. Choose a model that can decide when to call a tool, or allow one on this key.`)]);
    }
    if ((id === 'mistral-vibe' || id === 'codex' || id === 'stirrup') && availableProfiles.some((entry) => entry?.maxToolDefinitions === 1)
      && availableProfiles.every((entry) => entry?.functionTools === false || entry?.maxToolDefinitions === 1)) {
      return setup(false, [plain('settings', 'Choose another model', 'text',
        `${label} sends multiple tools. This route accepts only one tool per request. Choose a model that accepts multiple tools.`)]);
    }
    if (row === undefined) return setup(false, [plain('settings', 'Choose another model or agent', 'text', agentNoAuthorizedModel(id))]);
    if (row.clientDialects.length > 0 && row.clientDialects.every((dialect) => profiles?.[dialect]?.functionTools === false)) {
      return setup(false, [plain('settings', 'Choose another model', 'text', 'This model cannot call the tools a coding agent needs. Choose another model.')]);
    }
    const reason = id === 'codex' ? 'Codex requires support for tool namespaces and compatible thinking settings on OpenAI Responses.'
      : `${label} has no supported setup that preserves this model’s thinking and stateless requests through the gateway.`;
    return setup(false, [plain('settings', 'Choose another model or agent', 'text', `${reason} Choose another listed model, or use Pi or OpenCode for ${model}.`)]);
  }
  if ((id === 'mirror' || id === 'cursor') && fidelity === 'strict') {
    return setup(false, [plain('settings', 'Choose another client', 'text',
      `${label} cannot send a strict fidelity header. Use a client that can set x-tokedex-fidelity-policy to strict.`)]);
  }
  switch (id) {
    case 'stirrup': {
      const responses = api === 'responses';
      const client = responses ? 'OpenResponsesClient' : 'ChatCompletionsClient';
      const config = [
        'import os',
        `from stirrup.clients.${responses ? 'open_responses_client' : 'chat_completions_client'} import ${client}`,
        '',
        `client = ${client}(`,
        `    api_key=os.environ["${KEY_VARIABLE}"],`,
        `    base_url=${JSON.stringify(base + '/v1')},`,
        `    model=${JSON.stringify(model)},`,
        `    context_window_tokens=${profile?.contextWindowTokens ?? 32000},`,
        `    max_tokens=${outputCap(profile, 8192) ?? 8192},`,
        '    max_retries=0,',
        ...(responses ? ['    encrypted_reasoning=True,'] : []),
        ...(effort === undefined ? [] : [`    reasoning_effort=${JSON.stringify(effort)},`]),
        `    kwargs={"extra_headers": ${JSON.stringify(headers)}},`,
        ')',
      ].join('\n');
      return setup(true, [
        plain('config', 'Save as tokedex_client.py in your Stirrup project', 'text', config),
        plain('command', 'Check the client loads in the Python environment where Stirrup is installed.', 'shell',
          'python3 -c \'from tokedex_client import client; print(type(client).__name__)\''),
      ], `Import client from tokedex_client and pass it to Agent with your existing tools. ${thinking}`);
    }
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
        ANTHROPIC_CUSTOM_HEADERS: headerLines,
        // Claude Code's beta request fields (deferred tools) are refused here, which costs it a failed request a session.
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        // Prompt caching stays on: Claude models take its cache breakpoints and bill
        // cached reads, and other models drop them at best effort and cache on their own.
        // Omitting this lets Claude send its default effort even when thinking is disabled.
        CLAUDE_CODE_EFFORT_LEVEL: effort ?? 'auto',
        ...(outputCap(profile) === undefined ? {} : { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outputCap(profile)) }),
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
          finish: `For a selected CLI setup, tell me to restart Claude Code${singleTool ? ' with `claude --tools Bash`' : ''}. In the new session, /status shows ${base} as the base URL. Ask it to run a command that prints gateway-ok, then confirm its request appears in the gateway's Observability with the selected model and agent:claude-code tag. The models check only verifies the key. For the desktop app, follow the desktop setup above. ${thinking}`,
        })),
        keyed('command', 'Run in your terminal. These settings override saved connection settings for this session.', 'shell', token, shellQuote, ENV_KEY, (authToken) =>
          [
            `export ANTHROPIC_AUTH_TOKEN=${authToken}`,
            `claude --settings ${commandSettings}${singleTool ? ' --tools Bash' : ''}`,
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
      const { reasoningSummary } = codexSetupControls(profile);
      const searchMode = context.codexSearchMode;
      const effortSetup = effort === undefined
        ? 'Remove model_reasoning_effort and plan_mode_reasoning_effort from your existing config and any active profile before using this route. It accepts requests without an effort setting.'
        : `Replace existing model_reasoning_effort and plan_mode_reasoning_effort values in your config and any active profile with ${effort}.`;
      const defaultInstructionsSetup = 'Remove any model_catalog_json and model_instructions_file overrides from the config and active profile used for this connection so Codex loads its bundled instructions.';
      // Codex asks for live search whenever it runs with full access, whatever web_search says.
      const fullAccess = 'With full access (sandbox_mode "danger-full-access", or --dangerously-bypass-approvals-and-sandbox), Codex requests live web search even when its search setting is cached. To keep search in the cache, run Codex with the read-only or workspace-write sandbox';
      const searchSetup = searchMode === 'disabled'
        ? 'You chose to continue without web search. Set web_search to "disabled" in the config and active profile. Choose a compatible model before restoring search.'
        : searchMode === 'cached'
        ? `You chose cached search. Set web_search to "cached" in the config and active profile. ${row?.codexSearch === 'cached-translated' ? 'This setting can send queries to the public web and incur search fees.' : 'This route cannot run live search, so the gateway refuses a full-access session\'s search requests.'} ${fullAccess}, or set web_search to "disabled".`
        : `Keep your Codex search and tool settings. If a previous Tokedex setup disabled search or sub-agents, review those overrides with me before changing them. Live web search requires a model that can host it. With best_effort, the gateway can translate cached search into live web queries on verified providers. This can send queries outside the cache and incur search fees. If the route cannot preserve search, Tokedex rejects the request. Choose a compatible model or explicitly disable search in your client if supported. Use strict if you require cached search. ${fullAccess}. A successful shell command does not verify web search.`;
      const providerSetup = 'Replace the complete [model_providers.tokedex] section, including child tables. With env_key, remove any existing auth, aws or experimental_bearer_token settings from that provider.';
      const contextWindow = profile?.contextWindowTokens;
      const modelSettings = [
        'model_provider = "tokedex"',
        ...(searchMode === undefined ? [] : [`web_search = ${JSON.stringify(searchMode)}`]),
        ...(contextWindow === undefined ? [] : [`model_context_window = ${contextWindow}`]),
        ...(effort === undefined ? [] : [
          `model_reasoning_effort = ${JSON.stringify(effort)}`,
          `plan_mode_reasoning_effort = ${JSON.stringify(effort)}`,
        ]),
        `model_reasoning_summary = ${JSON.stringify(reasoningSummary)}`,
      ];
      const providerSettings = [
        'name = "Tokedex"',
        `base_url = ${JSON.stringify(`${base}/v1`)}`,
        `env_key = "${KEY_VARIABLE}"`,
        'wire_api = "responses"',
        'requires_openai_auth = false',
        `http_headers = { ${tomlHeaders} }`,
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
      const troubleshooting = [defaultInstructionsSetup, providerSetup, effortSetup, searchSetup];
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
            text: `Merge this into ~/.codex/config.toml, creating it if needed. Set the top-level values before any table heading, and replace matching values in any active profile. ${defaultInstructionsSetup} ${providerSetup} ${effortSetup} ${searchSetup} Codex reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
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
    case 'copilot': {
      // CLI aliases are unknown to Copilot's built-in model list. Advertise
      // the selected API's image support in each CLI setup as well as VS Code.
      const vision = profile?.inputModalities?.includes('image') ?? false;
      if (api === 'messages') {
        // Copilot CLI accepts an Anthropic origin and appends /v1/messages. Its default output budget is 8192.
        const cap = Math.min(8192, outputCap(profile, 8192) ?? 8192);
        // With an unknown router alias, Copilot's environment-only provider turns an
        // explicit effort into a manual token budget. Native adaptive routes need the named effort.
        const nativeEfforts = profile?.providerDialectIds.includes(CLIENT_DIALECTS.messages) && profile.reasoningModes.includes('adaptive')
          ? agentSetupEfforts(id, profile) : [];
        const nativeEffort = thinkingEffort(nativeEfforts);
        if (nativeEffort !== undefined) {
          const modelKey = modelConfigKey(model);
          const config = json({
            providers: [{ name: 'tokedex', type: 'anthropic', baseUrl: base, apiKeyCommand: `printenv ${KEY_VARIABLE}`, headers }],
            models: [{ id: modelKey, provider: 'tokedex', wireModel: model, maxOutputTokens: cap,
              ...(profile?.contextWindowTokens === undefined ? {} : { maxPromptTokens: profile.contextWindowTokens - cap }),
              capabilities: { supports: { vision, adaptive_thinking: 'required', reasoning_effort: nativeEfforts } } }],
          });
          const launch = [
            'export COPILOT_PROVIDERS_CONFIG="$HOME/.copilot/tokedex-providers.json"',
            `export COPILOT_MODEL=${shellQuote('tokedex/' + modelKey)}`,
            `copilot --reasoning-effort ${nativeEffort}${singleTool ? ' --available-tools=bash' : ''}`,
          ].join('\n');
          return setup(true, [
            plain('config', 'Save as ~/.copilot/tokedex-providers.json', 'json', config),
            keyed('command', 'After saving the provider config, start Copilot CLI 1.0.122 or later.', 'shell', token, shellQuote, '', exportingKey(token, launch)),
          ]);
        }
        return setup(true, [keyed('command', 'Run in your terminal with Copilot CLI 1.0.122 or later. The router selects the thinking effort.', 'shell', token, shellQuote, ENV_KEY, (key) => [
          'env COPILOT_PROVIDER_TYPE=anthropic',
          `COPILOT_PROVIDER_BASE_URL=${shellQuote(base)}`,
          `COPILOT_PROVIDER_API_KEY=${key}`,
          'COPILOT_PROVIDER_BEARER_TOKEN=',
          `COPILOT_MODEL=${shellQuote(model)}`,
          `COPILOT_PROVIDER_HEADERS=${shellQuote(headerLines)}`,
          `COPILOT_PROVIDER_VISION=${vision}`,
          `COPILOT_PROVIDER_MAX_OUTPUT_TOKENS=${cap}`,
          singleTool ? 'copilot --available-tools=bash' : 'copilot',
        ].join(' \\\n'))]);
      }
      return setup(true, [
        {
          // Only the model: VS Code stores the key it asks for under a name it generates and
          // writes that name into the entry's apiKey, so a whole entry pasted over it loses the key.
          ...plain('settings', 'In VS Code: run Chat: Manage Language Models, then Add Models → Custom Endpoint, choose Chat Completions and paste your key when asked. In the chatLanguageModels.json it opens, keep the apiKey VS Code wrote and make the entry\'s model match this. Agent mode lists a model only with toolCalling on; if it does not appear in the picker, restart VS Code.' + (singleTool ? ' In the chat tool picker, select only the terminal tool for this model.' : ''), 'json', json({
            id: model,
            name: model,
            url: `${base}/v1/chat/completions`,
            toolCalling: true,
            vision,
            // The model's own maximum, so thinking does not cut the reply short; 128000 when the
            // catalogue states none. Either leaves half the context window for the prompt.
            maxOutputTokens: outputCap(profile, 128000) ?? 128000,
            ...(profile?.contextWindowTokens === undefined
              ? { maxInputTokens: '<enter the model input limit in tokens>' }
              : { contextWindow: profile.contextWindowTokens }),
            ...(effort === undefined ? {} : {
              thinking: true,
              supportsReasoningEffort: efforts,
              reasoningEffortFormat: 'chat-completions',
            }),
            requestHeaders: headers,
          })),
          label: 'VS Code',
        },
        {
          ...keyed('command', 'In a terminal: starts Copilot CLI with these settings, with no GitHub sign-in. Add the first lines to your shell profile to keep them.', 'shell', token, shellQuote, ENV_KEY, (bearer) =>
            [
              `export COPILOT_PROVIDER_BASE_URL=${base}/v1`,
              `export COPILOT_PROVIDER_BEARER_TOKEN=${bearer}`,
              `export COPILOT_MODEL=${shellQuote(model)}`,
              `export COPILOT_PROVIDER_VISION=${vision}`,
              `export COPILOT_PROVIDER_HEADERS=${shellQuote(headerLines)}`,
              `copilot${effort === undefined ? '' : ` --reasoning-effort ${effort}`}${singleTool ? ' --available-tools=bash' : ''}`,
            ].join('\n'),
          ),
          label: 'Copilot CLI',
        },
      ], profile?.contextWindowTokens === undefined ? 'Replace maxInputTokens with the model’s input limit before saving.' : null);
    }
    case 'cursor':
      return setup(false, [
        plain('settings', 'In the Cursor editor, open Settings → Models → API Keys.', 'text', [`OpenAI API key: your Tokedex key (tokedex_ik_…)`, 'Use OpenAI API Key: on', `Override OpenAI Base URL: ${base}/v1`, `Add model: ${model}`].join('\n')),
      ], `${privateOrigin(base)
        ? 'Cursor cannot reach this address. Use a public HTTPS gateway URL with the Cursor editor.'
        : 'Use these settings in the Cursor editor with a public HTTPS gateway URL.'}`);
    case 'opencode': {
      const key = modelConfigKey(model);
      const config = json({
        $schema: 'https://opencode.ai/config.json',
        model: `tokedex/${key}`,
        ...(singleTool ? { default_agent: 'tokedex-shell' } : {}),
        agents: {
          'tokedex-shell': {
            mode: 'primary', description: 'Run shell commands.',
            system: 'Use the shell tool when the user asks you to run a command. Put the shell command in its command argument. Read the command output before you answer.',
            // Deny the other built-in actions and keep the user's shell approval rules.
            permissions: ['read', 'edit', 'glob', 'grep', 'subagent', 'skill', 'question', 'classify', 'webfetch', 'websearch',
              'generate_*', 'automation*', 'execute', 'browser', 'session*', 'worktree*', 'opencode_*']
              .map((action) => ({ action, resource: '*', effect: 'deny' })),
          },
        },
        providers: {
          'tokedex': {
            name: 'Tokedex',
            env: [KEY_VARIABLE],
            package: api === 'responses' ? '@opencode/ai/providers/openai-compatible/responses' : '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: `${base}/v1` },
            headers,
            ...(api === 'responses' ? { body: { store: false } } : {}),
            models: { [key]: {
              modelID: model, name: model,
              ...(effort === undefined ? {} : { settings: { reasoningEffort: effort } }),
              capabilities: {
                input: ['text', ...(profile?.inputModalities ?? []).map((kind) => kind === 'file' ? 'pdf' : kind)],
                ...(effort === undefined ? {} : { reasoning: { supported: true, effort: efforts } }),
              },
              ...(profile?.contextWindowTokens === undefined ? {} : { limit: { context: profile.contextWindowTokens, ...(outputCap(profile) === undefined ? {} : { output: outputCap(profile) }) } }),
            } },
          },
        },
      });
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `${singleTool ? 'In the project’s opencode.json, merge the tokedex provider and tokedex-shell agent, and set model and default_agent as shown. Disable any extra tools supplied by plugins or MCP servers for this project.' : 'Merge the "tokedex" entry into "providers" and set "model" in ~/.config/opencode/opencode.json, creating it if needed and keeping everything else. To use the optional shell-only profile, also merge "tokedex-shell" into "agents".'} OpenCode reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'json',
            snippet: config,
          }],
          finish: `Tell me to restart OpenCode 2 (@opencode/cli) from a shell where ${KEY_VARIABLE} is set. ${thinking} Use the model's variants to change effort.`,
        })),
        plain('config', singleTool ? 'In opencode.json in this project. Disable extra plugin and MCP tools for this model.' : 'In ~/.config/opencode/opencode.json, or opencode.json in your project', 'json', config),
      ], 'Requires OpenCode 2 (@opencode/cli).');
    }
    case 'pi': {
      const config = json({
        $schema: 'https://pi.dev/schemas/models.schema.json',
        providers: {
          'tokedex': {
            name: 'Tokedex',
            baseUrl: api === 'messages' ? base : `${base}/v1`,
            api: api === 'messages' ? 'anthropic-messages' : api === 'responses' ? 'openai-responses' : 'openai-completions',
            apiKey: `$${KEY_VARIABLE}`,
            headers,
            ...(api === 'chat' ? { compat: { supportsStore: false, supportsReasoningEffort: true, thinkingFormat: 'openai' } } : {}),
            // Use Pi's fine-grained streaming header instead of per-tool
            // eager_input_streaming, which Chat cannot represent.
            ...(api === 'messages' ? { compat: { forceAdaptiveThinking: true, supportsEagerToolInputStreaming: false } } : {}),
            models: [{
              id: model, name: model, reasoning: effort !== undefined,
              input: profile?.inputModalities?.includes('image') ? ['text', 'image'] : ['text'],
              ...(effort === undefined ? {} : { thinkingLevelMap: Object.fromEntries(THINKING_LEVELS.map((level) => [level, efforts.includes(level) ? level : null])) }),
              ...(profile?.contextWindowTokens === undefined ? {} : { contextWindow: profile.contextWindowTokens }),
              ...(outputCap(profile) === undefined ? {} : { maxTokens: outputCap(profile) }),
            }],
          },
        },
      });
      const command = `pi --provider tokedex --model ${shellQuote(model)}${effort === undefined ? '' : ` --thinking ${effort}`}${singleTool ? ' --tools bash' : ''}`;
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
      const key = modelConfigKey(model);
      // Some Chat providers default to a completion too short even for the reasoning
      // before a tool call. Grok applies this setting to Chat and Responses alike.
      const chatOnly = profile?.providerDialectIds.length === 1 && profile.providerDialectIds[0] === CLIENT_DIALECTS.chat;
      const maxOutput = outputCap(profile, chatOnly && effort !== undefined ? 8192 : undefined);
      // --tools Shell still exposes background jobs and MCP helpers in the unified client.
      const launch = singleTool
        ? 'grok --tools Shell --disallowed-tools Await,GetMcpTools,ListMcpResources,FetchMcpResource,CallMcpTool --disable-web-search'
        : 'grok';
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
        `name = ${JSON.stringify(model)}`,
        `base_url = ${JSON.stringify(`${base}/v1`)}`,
        `api_backend = ${JSON.stringify(api === 'responses' ? 'responses' : 'chat_completions')}`,
        'reasoning_summary = "none"',
        ...(maxOutput === undefined ? [] : [`max_completion_tokens = ${maxOutput}`]),
        ...(effort === undefined ? [] : [`reasoning_efforts = ${JSON.stringify(efforts)}`]),
        `env_key = "${KEY_VARIABLE}"`,
        `extra_headers = { ${tomlHeaders} }`,
      ].join('\n');
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Merge this into ~/.grok/config.toml (the user file: a project's .grok/config.toml cannot set models), creating it if needed: set default, session_summary and image_description under [models], and add or replace the [model.${JSON.stringify(key)}] table, keeping everything else. Grok Build reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'toml',
            snippet: toml,
          }],
          finish: `Tell me to run \`${launch}\` from a shell where ${KEY_VARIABLE} is set. ${thinking}`,
        })),
        plain('config', 'In ~/.grok/config.toml', 'toml', toml),
        ...(singleTool ? [keyed('command', 'Start Grok Build with one shell tool', 'shell', token, shellQuote, '', exportingKey(token, launch))] : []),
      ]);
    }
    case 'kimi-code': {
      // Kimi's Messages adapter requests 64000 tokens by default. Chat and Responses leave the cap unset.
      const defaultOutput = 64000;
      const capMessagesDefault = api === 'messages' && profile?.contextWindowTokens !== undefined && profile.contextWindowTokens < 2 * defaultOutput;
      const maxOutput = outputCap(profile, capMessagesDefault ? defaultOutput : undefined);
      const config = ['[thinking]', `enabled = ${effort !== undefined}`, ...(effort === undefined ? [] : [`effort = ${JSON.stringify(effort)}`])].join('\n');
      const command = (apiKey: string) => [
        `export KIMI_MODEL_PROVIDER_TYPE=${api === 'messages' ? 'anthropic' : api === 'chat' ? 'openai' : 'openai_responses'}`,
        `export KIMI_MODEL_BASE_URL=${base}${api === 'messages' ? '' : '/v1'}`,
        `export KIMI_MODEL_API_KEY=${apiKey}`,
        `export KIMI_MODEL_NAME=${shellQuote(model)}`,
        `export KIMI_CODE_CUSTOM_HEADERS=${shellQuote(headerLines)}`,
        ...(profile?.contextWindowTokens === undefined ? [] : [`export KIMI_MODEL_MAX_CONTEXT_SIZE=${profile.contextWindowTokens}`]),
        ...(maxOutput === undefined ? [] : [`export KIMI_MODEL_MAX_OUTPUT_SIZE=${maxOutput}`]),
        ...(effort === undefined ? [] : ['export KIMI_MODEL_CAPABILITIES=thinking']),
        ...(singleTool ? [
          'kimi_profile="${KIMI_CODE_HOME:-$HOME/.kimi-code}/tokedex-shell.md"',
          `test -e "$kimi_profile" || printf '%s\\n' '---' 'name: tokedex-shell' 'description: Coding with a single shell tool' 'tools: [Bash]' '---' '\${base_prompt}' > "$kimi_profile"`,
          'kimi --agent-file "$kimi_profile"',
        ] : ['kimi']),
      ].join('\n');
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [
            { text: 'Merge this thinking section into ~/.kimi-code/config.toml, creating it if needed and keeping other settings.', language: 'toml', snippet: config },
            { text: 'Add these export lines to my shell profile, then show me the launch command. Keep the key as an environment reference.', language: 'shell', snippet: command(ENV_KEY) },
          ],
          finish: `Tell me to ${singleTool ? 'run the launch command above to start Kimi Code with its shell profile' : 'start Kimi Code'} from a new shell where ${KEY_VARIABLE} is set. ${thinking}`,
        })),
        plain('config', 'Merge into ~/.kimi-code/config.toml before starting Kimi Code', 'toml', config),
        keyed('command', 'After saving the config above, run in your terminal. Add the export lines to your shell profile to keep them.', 'shell', token, shellQuote, ENV_KEY, command),
      ]);
    }
    case 'mistral-vibe': {
      const alias = modelConfigKey(model);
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
        `extra_headers = { ${tomlHeaders} }`,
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
      // The pinned Pi adapter reserves 4,096 tokens in addition to the estimated prompt.
      // At 8K its full headless tool list leaves one output token on the first coding turn.
      const smallWindow = profile?.contextWindowTokens !== undefined && profile.contextWindowTokens <= 8192;
      const webPreset = smallWindow ? ' If the full tool list exceeds this model’s context window, choose a model with a larger one.' : '';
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
        ...entries.map(([name, value]) => `          ${name}: ${JSON.stringify(value)}`),
        '        models:',
        `          - id: ${JSON.stringify(model)}`,
        ...(profile?.contextWindowTokens === undefined ? [] : [`            contextWindow: ${profile.contextWindowTokens}`]),
        // DeepSeek Harness asks for 128000 output tokens when given no cap.
        ...(outputCap(profile, 128000) === undefined ? [] : [`            maxTokens: ${outputCap(profile, 128000)}`]),
        `            reasoningEfforts: ${effort === undefined ? 'false' : JSON.stringify(Object.fromEntries(efforts.map((value) => [value, value])))}`,
        '- id: agent-default-model',
        '  config:',
        '    provider: tokedex',
        `    model: ${JSON.stringify(model)}`,
        ...(effort === undefined ? [] : [`    reasoningEffort: ${effort}`]),
      ].join('\n');
      const file = '~/.dsh/tokedex.patch.yml';
      const command = `npx @deepseek-ai/dsh@0.2.2-rc.5 web --patch ${file}`;
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Write this to ${file}, creating the folder if needed. DeepSeek Harness reads the key from ${KEY_VARIABLE} itself, so never write the key into the file.`,
            language: 'yaml',
            snippet: yaml,
          }],
          finish: `Tell me to start DeepSeek Harness with \`${command}\` from a shell with Node.js 24.9 or newer and ${KEY_VARIABLE} set.${webPreset} ${thinking}`,
        })),
        plain('config', `Save as ${file}`, 'yaml', yaml),
        keyed('command', 'In a terminal, once the file is saved', 'shell', token, shellQuote, '', exportingKey(token, command)),
      ], `Requires Node.js 24.9 or newer. This patch replaces custom providers saved in the Web UI.${webPreset}`);
    }
    case 'mirror': {
      const nativeApi = api === 'responses' ? 'openai-responses' : 'openai-chat-completions';
      const providerEnv = api === 'responses' ? 'OPENAI' : 'OPENROUTER';
      const limits = [
        ...(outputCap(profile, 64000) === undefined ? [] : [`  --max-tokens ${outputCap(profile, 64000)}`]),
        ...(profile?.contextWindowTokens === undefined ? [] : [`  --context-window ${profile.contextWindowTokens}`]),
      ];
      if (singleTool) {
        return setup(false, [
          keyed('command', 'Inside a disposable sandbox, start the Mirror worker', 'shell', token, shellQuote, ENV_KEY, (apiKey) =>
            [`OPENAI_API_KEY=${apiKey} "\${MIRROR_AGENT_BIN:?Set MIRROR_AGENT_BIN to the bundled mirror-agent executable}" serve`,
              `  --api ${nativeApi}`, `  --base-url ${shellQuote(base + '/v1')}`, `  --model ${shellQuote(model)}`,
              ...(effort === undefined ? [] : [`  --reasoning-effort ${effort}`]), ...limits,
              '  --tools bash --bind 127.0.0.1:0 --in-memory-output'].join(' \\\n'),
          ),
        ], 'This route accepts one tool. Mirror’s bundled HTTP worker exposes Bash alone and runs commands without approval. Use it in an isolated sandbox. The Connect a coding agent guide explains how to locate the worker and send a task.');
      }
      // Mirror keeps the session's tool set and token limits when switching models.
      const maxTokens = outputCap(profile, 64000) ?? 64000;
      const compatible = catalogue?.filter((candidate) => {
        const target = candidate.clientProfiles?.[CLIENT_DIALECTS[api]];
        return compatibleAgentApi(id, candidate, api) && target?.maxToolDefinitions !== 1
          && (effort === undefined || (target !== undefined && agentSetupEfforts(id, target).includes(effort)))
          && maxTokens <= (outputCap(target, 64000) ?? 64000)
          && (profile?.contextWindowTokens ?? 0) <= (target?.contextWindowTokens ?? Infinity);
      }) ?? [];
      const picker = catalogueCandidates(compatible, api, allowedModels);
      const ids = catalogue === undefined || explicitOnly ? [model] : picker.map((candidate) => candidate.id);
      const file = '~/.mirror/tokedex-models.json';
      return setup(false, [
        plain('config', `Save as ${file}`, 'json', json(ids.map((id) => ({ id, label: id, api: nativeApi, base_url: base + '/v1' })))),
        keyed('command', 'In a terminal, once the models file is saved', 'shell', token, shellQuote, ENV_KEY, (apiKey) =>
          [`MIRROR_MODELS_CONFIG="$HOME/.mirror/tokedex-models.json" ${providerEnv}_BASE_URL=${shellQuote(base + '/v1')} ${providerEnv}_API_KEY=${apiKey} mirror`, `  --api ${nativeApi}`, `  --base-url ${shellQuote(base + '/v1')}`,
            `  --model ${shellQuote(model)}`, `  --reasoning-effort ${effort ?? 'none'}`, ...limits].join(' \\\n'),
        ),
      ]);
    }
    case 'cline': {
      // Cline's openai-codex adapter explicitly sets store:false. Give it a dedicated data
      // directory so configuring a gateway cannot overwrite a user's existing Codex sign-in.
      const responses = api === 'responses';
      const directory = singleTool ? 'tokedex-single-tool' : responses ? 'tokedex' : undefined;
      const dataDir = directory === undefined ? '' : ` --data-dir ~/.cline/${directory}`;
      const settingsDir = `/.cline/${directory ?? 'data'}/settings`;
      const settings = responses ? [
        'const source = c.providers["openai-compatible"]',
        `c.providers["openai-codex"] = { ...source, settings: { ...source.settings, provider: "openai-codex", protocol: "openai-responses", client: "openai", capabilities: ["tools", "streaming"], headers: ${JSON.stringify(headers)} } }`,
        'c.lastUsedProvider = "openai-codex"',
      ].join('; ') : `c.providers["openai-compatible"].settings.headers = ${JSON.stringify(headers)}`;
      const tagging = `node -e 'const f = os.homedir() + "${settingsDir}/providers.json", c = JSON.parse(fs.readFileSync(f, "utf8")); ${settings}; fs.writeFileSync(f, JSON.stringify(c, null, 2))'`;
      const command = (apiKey: string) => [
        `cline auth${dataDir} -p openai -k ${apiKey} -b ${base}/v1 -m ${shellQuote(model)}`,
        tagging,
        ...(singleTool ? [`node -e 'const f = os.homedir() + "${settingsDir}/global-settings.json", c = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {}; c.disabledTools = ["read_files", "editor", "submit_and_exit"]; fs.writeFileSync(f, JSON.stringify(c, null, 2))'`] : []),
      ].join('\n');
      const launch = `cline${dataDir}${responses ? ' -P openai-codex' : effort === undefined ? '' : ` --thinking ${effort}`}`;
      return setup(true, [
        plain('prompt', promptWhere, 'text', setupPrompt({
          label, base, api, model,
          steps: [{
            text: `Point the Cline CLI at the gateway and tag its requests with these commands. The first reads the key from ${KEY_VARIABLE} without showing it; the second saves the ${TAGS_HEADER} header with Cline's provider settings.${singleTool ? ' This route accepts one tool. The last setup command leaves only run_commands enabled in a dedicated Cline profile.' : ''} If the cline command is missing, ask me before installing it (npm install -g cline).`,
            language: 'shell',
            snippet: command(ENV_KEY),
          }],
          finish: `Tell me to run \`${launch}\` in a project to start. ${thinking}`,
        })),
        ...(responses || singleTool ? [] : [plain('settings', 'In VS Code: Cline → Settings → API Configuration', 'text', [
          'API Provider: OpenAI Compatible',
          `Base URL: ${base}/v1`,
          'OpenAI Compatible API Key: your Tokedex key (tokedex_ik_…)',
          `Model ID: ${model}`,
          ...entries.map(([name, value]) => `Custom Headers: add ${name} with the value ${value}`),
          ...(providerDefault ? [thinking] : effort === undefined
            ? profile !== undefined && setupEfforts(profile).includes('none') ? ['Reasoning Effort: none (this route has no positive thinking effort)'] : []
            : [`Reasoning Effort: ${effort} (choose this explicitly; Default does not enable it)`]),
        ].join('\n'))]),
        keyed('command', 'In a terminal, in your project: configures Cline and starts it with the selected thinking effort', 'shell', token, shellQuote, ENV_KEY, (apiKey) => `${command(apiKey)}\n${launch}`),
      ]);
    }
  }
}

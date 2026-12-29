import type { CompiledClientProfile, CompiledEngine } from '@tokedex/engine';
import { codexSetupControls, type CodexSearch } from '@tokedex/gateway-dashboard';
import type { KeyDiscoveryScope } from './app/exposure.js';
import { compiledResponsesBinding } from './standard-bindings.js';

// Match the ordinary client's local functions and namespace sizes. Admission
// checks the whole declaration on one member, including tool-count limits.
function localTool(name: string) {
  return { type: 'function', name, parameters: { type: 'object', properties: {} } };
}
const tools = [
  ...['exec_command', 'write_stdin', 'view_image', 'list_agent_models'].map(localTool),
  ...[1, 5, 3].map((size, index) => ({
    type: 'namespace', name: `local_${index}`, description: 'Local tools',
    tools: Array.from({ length: size }, (_, i) => localTool(`action_${i}`)),
  })),
];

export function inspectCodexSearch(engine: CompiledEngine, tenantId: string, model: string, profile: CompiledClientProfile, scope: KeyDiscoveryScope): CodexSearch {
  const { effort, reasoningSummary, fidelity } = codexSetupControls(profile);
  // Exact-only deployments serve a best-effort request under their strict ceiling.
  const admitted = profile.fidelityModes.includes(fidelity) ? fidelity : 'strict';
  if (!profile.toolNamespaceModes?.includes(admitted) || profile.functionTools === false || profile.requiresExplicitToolChoice) return 'incompatible';
  const codec = compiledResponsesBinding().codec;
  const reasoning = { ...(effort === undefined ? {} : { effort }), ...(reasoningSummary === 'none' ? {} : { summary: reasoningSummary }) };
  const inspect = (live?: boolean) => {
    const request = codec.decode({
      model, input: 'Write a program.', stream: true, store: false, tool_choice: 'auto',
      parallel_tool_calls: true, include: ['reasoning.encrypted_content'],
      ...(Object.keys(reasoning).length === 0 ? {} : { reasoning }),
      tools: live === undefined ? tools : [...tools, { type: 'web_search', external_web_access: live }],
    });
    return engine.inspectToolRequest({ tenantId, publicModelId: model, clientDialectId: 'openai.responses' },
      { ...request, fidelity }, scope);
  };
  const cached = inspect(false);
  if (cached === undefined) return inspect() === undefined ? 'incompatible' : 'disabled';
  const live = inspect(true);
  if (live === undefined) return cached === 'translated' ? 'cached-translated' : 'cached';
  return cached === 'native' && live === 'native' ? 'native' : 'translated';
}

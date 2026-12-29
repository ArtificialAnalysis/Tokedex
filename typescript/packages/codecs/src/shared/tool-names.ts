import type { FidelityIssue, ToolDefinition } from '@tokedex/core/ir';

/**
 * Each function or custom tool whose name an earlier one has taken, among
 * `names` if given. Where a custom tool is sent as a function, its calls come
 * back as function calls, told from a function's by name alone.
 */
export function duplicateToolNames(tools: readonly ToolDefinition[] | null | undefined, names?: ReadonlySet<string>): readonly FidelityIssue[] {
  const seen = new Set<string>();
  const issues: FidelityIssue[] = [];
  (tools ?? []).forEach((tool, index) => {
    if (tool.type !== 'function' && tool.type !== 'custom') return;
    if (names?.has(tool.name) === false) return;
    if (seen.has(tool.name)) issues.push({ path: `$.tools[${index}].name`, feature: 'tool name declared twice', fidelity: 'unsupported' });
    seen.add(tool.name);
  });
  return issues;
}

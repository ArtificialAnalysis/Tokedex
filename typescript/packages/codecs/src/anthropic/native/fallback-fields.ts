import { type NativeObject, bad, object, string } from './wire-values.js';
import { OUTPUT_EFFORTS } from '../efforts.js';
import type { CompiledAnthropicRequestHeaders } from './request-state.js';

function fallbackRequestKeys(value: NativeObject, path: string, keys: readonly string[]): void {
  // These native fields can contain opaque credit material. Even an unexpected
  // key is caller data, so diagnostics identify only the fixed schema path.
  if (Object.keys(value).some((key) => !keys.includes(key))) bad(`${path}: unexpected parameter`);
}

function fallbackNumber(value: unknown, path: string, minimum: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) bad(`${path}: expected a finite number >= ${minimum}`);
}

function fallbackChoice(value: unknown, path: string, choices: readonly string[]): void {
  if (value !== undefined && value !== null && (typeof value !== 'string' || !choices.includes(value))) bad(`${path}: expected ${choices.join(', ')} or null`);
}

function fallbackThinking(value: unknown, path: string): void {
  if (value === undefined || value === null) return;
  const thinking = object(value, path);
  if (thinking.type === 'disabled' || thinking.type === 'between_tools') {
    fallbackRequestKeys(thinking, path, ['type']);
    return;
  }
  if (thinking.type !== 'enabled' && thinking.type !== 'adaptive') bad(`${path}.type: expected enabled, adaptive, disabled, or between_tools`);
  fallbackRequestKeys(thinking, path, thinking.type === 'enabled' ? ['type', 'budget_tokens', 'display', 'block_binding'] : ['type', 'display', 'block_binding']);
  if (thinking.type === 'enabled') fallbackNumber(thinking.budget_tokens, `${path}.budget_tokens`, 1024);
  fallbackChoice(thinking.display, `${path}.display`, ['summarized', 'omitted', 'updates']);
  if (thinking.block_binding !== undefined && thinking.block_binding !== null) {
    const binding = object(thinking.block_binding, `${path}.block_binding`);
    fallbackRequestKeys(binding, `${path}.block_binding`, ['prefix_mismatch_behavior']);
    fallbackChoice(binding.prefix_mismatch_behavior, `${path}.block_binding.prefix_mismatch_behavior`, ['error', 'drop_block']);
  }
}

function fallbackOutputConfig(value: unknown, path: string): void {
  if (value === undefined || value === null) return;
  const output = object(value, path);
  fallbackRequestKeys(output, path, ['effort', 'format', 'task_budget']);
  fallbackChoice(output.effort, `${path}.effort`, OUTPUT_EFFORTS);
  if (output.format !== undefined && output.format !== null) {
    const format = object(output.format, `${path}.format`);
    fallbackRequestKeys(format, `${path}.format`, ['type', 'schema']);
    if (format.type !== 'json_schema') bad(`${path}.format.type: expected json_schema`);
    object(format.schema, `${path}.format.schema`);
  }
  if (output.task_budget !== undefined && output.task_budget !== null) {
    const budget = object(output.task_budget, `${path}.task_budget`);
    fallbackRequestKeys(budget, `${path}.task_budget`, ['type', 'total', 'remaining']);
    if (budget.type !== 'tokens') bad(`${path}.task_budget.type: expected tokens`);
    fallbackNumber(budget.total, `${path}.task_budget.total`, 1024);
    if (budget.remaining !== undefined && budget.remaining !== null) fallbackNumber(budget.remaining, `${path}.task_budget.remaining`, 0);
  }
}

/** Lexical validation only; target permissions and effective model limits are separate authority. */
export function validatePreservedFallbackRequest(raw: NativeObject, headers: CompiledAnthropicRequestHeaders): void {
  const fallbacks = raw.fallbacks;
  const activeFallbacks = fallbacks !== undefined && fallbacks !== null;
  if (activeFallbacks && fallbacks !== 'default') {
    if (!Array.isArray(fallbacks) || fallbacks.length > 3) bad('$.fallbacks: expected default or an array of at most three entries');
    const models = new Set<string>();
    fallbacks.forEach((value, index) => {
      const path = `$.fallbacks[${index}]`;
      const entry = object(value, path);
      fallbackRequestKeys(entry, path, ['model', 'max_tokens', 'output_config', 'speed', 'thinking']);
      const model = string(entry.model, `${path}.model`);
      if (model === '') bad(`${path}.model: expected a non-empty string`);
      if (models.has(model)) bad(`${path}.model: duplicate model identifier`);
      models.add(model);
      if (entry.max_tokens !== undefined && entry.max_tokens !== null) fallbackNumber(entry.max_tokens, `${path}.max_tokens`, 0);
      fallbackChoice(entry.speed, `${path}.speed`, ['standard', 'fast']);
      fallbackThinking(entry.thinking, `${path}.thinking`);
      fallbackOutputConfig(entry.output_config, `${path}.output_config`);
    });
  }
  const betas = headers.betas ?? [];
  if (activeFallbacks) {
    const fallbackBetas = betas.filter((beta) => beta.startsWith('server-side-fallback-'));
    if (fallbackBetas.some((beta) => beta !== 'server-side-fallback-2026-06-01' && beta !== 'server-side-fallback-2026-07-01')) bad('$.headers.anthropic-beta: unsupported server-side fallback date');
    if (fallbacks === 'default' && fallbackBetas.includes('server-side-fallback-2026-06-01') && !fallbackBetas.includes('server-side-fallback-2026-07-01')) bad('$.headers.anthropic-beta: default fallback requires the July date when a fallback date is supplied');
  }
  const credit = raw.fallback_credit_token;
  if (credit === undefined || credit === null) return;
  if (activeFallbacks) bad('$.fallback_credit_token: cannot combine with active fallbacks');
  if (typeof credit === 'string') return;
  const token = object(credit, '$.fallback_credit_token');
  fallbackRequestKeys(token, '$.fallback_credit_token', ['token', 'mode']);
  if (typeof token.token !== 'string' || token.token.length < 1 || token.token.length > 2048) bad('$.fallback_credit_token.token: expected a string of length 1..2048');
  if (token.mode !== undefined && token.mode !== 'strict' && token.mode !== 'best_effort') bad('$.fallback_credit_token.mode: expected strict or best_effort');
  if (betas.some((beta) => beta.startsWith('fallback-credit-')) && !betas.includes('fallback-credit-2026-07-01')) bad('$.headers.anthropic-beta: object fallback credit requires the July date when a credit date is supplied');
}

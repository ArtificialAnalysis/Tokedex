import type { CompiledDeploymentView, CompiledGroupView } from '../../../src/client.js';
import type { SpanDetail } from '../../../src/observability-dto.js';

export interface CapturedTask {
  prompt: string;
  systemPrompt?: string;
  answer?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(content: unknown, kind: 'input_text' | 'output_text'): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part: unknown) => record(part) && (part['type'] === 'text' || part['type'] === kind)
    && typeof part['text'] === 'string' ? [part['text']] : []).join('\n');
}

function message(item: unknown): item is Record<string, unknown> {
  return record(item) && (item['type'] === undefined || item['type'] === 'message');
}

/** The recorder stores a canonical result or a flat chat completion. Never walk arbitrary output fields. */
function finalAnswer({ response, status, finishReason }: Pick<SpanDetail, 'response' | 'status' | 'finishReason'>): string {
  if (status !== 'ok' || finishReason !== 'stop' || !record(response)) return '';
  const result = response['result'];
  if (result === undefined) {
    const calls = response['toolCalls'];
    return message(response) && (response['role'] === undefined || response['role'] === 'assistant')
      && !response['refusal'] && (response['finishReason'] == null || response['finishReason'] === 'stop')
      && (calls === undefined || (Array.isArray(calls) && calls.length === 0))
      && typeof response['text'] === 'string' ? response['text'] : '';
  }
  if (!record(result) || !Array.isArray(result['responses']) || result['responses'].length !== 1) return '';
  const completion: unknown = result['responses'][0];
  if (!record(completion) || completion['status'] !== 'completed' || !Array.isArray(completion['output'])) return '';
  const termination = completion['termination'];
  if (termination != null && (!record(termination) || termination['reason'] !== 'stop')) return '';
  const output: unknown[] = completion['output'].filter((item: unknown) => !record(item) ||
    !(item['type'] === 'reasoning' || (item['type'] === 'message' && item['phase'] === 'commentary')));
  const [last] = output;
  if (output.length !== 1 || !message(last) || last['role'] !== 'assistant'
    || (last['status'] != null && last['status'] !== 'completed')
    || (last['phase'] != null && last['phase'] !== 'final_answer')) return '';
  return text(last['content'], 'output_text');
}

/** Offer only system instructions in effect at the selected user turn and the answer to the final turn. */
export function capturedTasks(span: Pick<SpanDetail, 'request' | 'response' | 'status' | 'finishReason'>): CapturedTask[] {
  const { request } = span;
  if (!record(request) || ('messages' in request && 'input' in request)) return [];
  const input = request['input'];
  const messages: unknown = typeof input === 'string' ? [{ role: 'user', content: input }] : request['messages'] ?? input;
  if (!Array.isArray(messages)) return [];
  const instructions = request['instructions'];
  const system = Array.isArray(instructions)
    ? instructions.flatMap((item: unknown) => message(item) && item['role'] === 'system' ? [text(item['content'], 'input_text')] : [])
    : [text(instructions ?? request['system'], 'input_text')];
  let systemPrompt = system.filter((line) => line.trim()).join('\n\n');
  return messages.flatMap((item: unknown, index) => {
    if (!message(item) || (item['role'] !== 'system' && item['role'] !== 'user')) return [];
    const prompt = text(item['content'], 'input_text');
    if (!prompt.trim()) return [];
    if (item['role'] === 'system') {
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
      return [];
    }
    const answer = index === messages.length - 1 ? finalAnswer(span) : '';
    return [{ prompt, ...(systemPrompt ? { systemPrompt } : {}), ...(answer.trim() ? { answer } : {}) }];
  });
}

/** Match the dispatched provider and model, never a request alias or a router's current pick. */
export function capturedModel(
  span: Pick<SpanDetail, 'provider' | 'model' | 'request'>,
  groups: readonly CompiledGroupView[],
  deployments: readonly CompiledDeploymentView[],
): { releaseSlug: string; effort?: string } | undefined {
  const ids = new Set(deployments.flatMap((d) => d.providerId === span.provider && d.upstreamModelId === span.model ? d.groupIds : []));
  const matches = groups.filter((g) => ids.has(g.groupId));
  const releaseSlug = matches[0]?.releaseSlug;
  if (!releaseSlug || ids.size !== matches.length
    || !matches.every((g) => g.addressable && g.listed && g.releaseSlug === releaseSlug)) return undefined;
  const request = record(span.request) ? span.request : {};
  const reasoning = request['reasoning'];
  const effort = record(reasoning) ? reasoning['effort'] : request['reasoning_effort'];
  return typeof effort === 'string' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
    ? { releaseSlug, effort } : { releaseSlug };
}

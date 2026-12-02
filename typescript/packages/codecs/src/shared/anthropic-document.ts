import type { Annotation, CanonicalResponseRequest, FidelityIssue, InputContentPart, InputItem, JsonObject, ProviderDegradationRule, ProviderRequestFeature } from '@tokedex/core/ir';
import { inputParts } from './input-parts.js';

// A Messages document's `context` and `citations` switch ride its canonical
// part under `extensions['anthropic.messages']`. A target with no field for
// them is sent the context as text just before the document, and is never
// asked for citations: none of them can return a citation into a document.
// Strict refuses a document that asks for them; best effort sends it without
// the request, a reviewed degradation. Assistant text an Anthropic upstream
// cited is replayed there without its citations. One issue covers each kind,
// so a long conversation cannot outgrow the fidelity report header.

const NAMESPACE = 'anthropic.messages';

function documentFields(part: InputContentPart): JsonObject | undefined {
  return part.type === 'input_file' || part.type === 'input_image' ? part.extensions?.[NAMESPACE] : undefined;
}

export function documentContext(part: InputContentPart): string | undefined {
  const context = documentFields(part)?.['context'];
  return typeof context === 'string' ? context : undefined;
}

function citationsRequested(part: InputContentPart): boolean {
  const citations = documentFields(part)?.['citations'];
  return typeof citations === 'object' && citations !== null && !Array.isArray(citations) && (citations as JsonObject)['enabled'] === true;
}

/** Each part encoded in order, a document's context as a text part just before it. */
export function withDocumentContext<T>(parts: readonly InputContentPart[], encode: (part: InputContentPart, index: number) => T, text: (context: string) => T): T[] {
  return parts.flatMap((part, index) => {
    const context = documentContext(part);
    return context === undefined ? [encode(part, index)] : [text(context), encode(part, index)];
  });
}

function counted(paths: readonly string[], one: string, many: (count: number) => string): string {
  return paths.length === 1 ? one : many(paths.length);
}

export function documentContextIssues(request: CanonicalResponseRequest, code: `provider.${string}.document_context_inlined`, target: string): FidelityIssue[] {
  const paths = inputParts(request).flatMap(({ part, path }) => documentContext(part) === undefined ? [] : [`${path}.extensions.anthropic.messages.context`]);
  if (paths.length === 0) return [];
  const sent = counted(paths, 'one document\'s context is', (count) => `${count} documents' contexts are`);
  return [{ code, path: paths[0]!, feature: 'document context', fidelity: 'lossless_transform', reason: `${target} has no document context field, so ${sent} sent as text just before the document.` }];
}

const DOCUMENT_CITATIONS_FEATURE: ProviderRequestFeature = 'document.citations';

function citationPaths(request: CanonicalResponseRequest): string[] {
  return inputParts(request).flatMap(({ part, path }) => citationsRequested(part) ? [`${path}.extensions.anthropic.messages.citations`] : []);
}

/** The profile feature a citations request selects, so a reviewed rule can omit it. */
export function documentCitationFeatures(request: CanonicalResponseRequest): ProviderRequestFeature[] {
  return citationPaths(request).length === 0 ? [] : [DOCUMENT_CITATIONS_FEATURE];
}

// Reported at the input, the one path a compiled degradation decision can
// name; the documents that ask are its related paths.
export function documentCitationIssues(request: CanonicalResponseRequest, code: `provider.degradation.${string}.document_citations_omitted`, target: string): FidelityIssue[] {
  const paths = citationPaths(request);
  if (paths.length === 0) return [];
  const asked = counted(paths, 'a document asks', (count) => `${count} documents ask`);
  return [{ code, path: '$.input', relatedPaths: paths, feature: 'document citations', fidelity: 'unsupported', reason: `${asked} for citations, which only an Anthropic Messages upstream returns; ${target} cannot.` }];
}

export function documentCitationsDegradation(code: `provider.degradation.${string}.document_citations_omitted`, target: string): ProviderDegradationRule {
  return {
    code,
    when: { all: [DOCUMENT_CITATIONS_FEATURE] },
    path: '$.input',
    feature: 'document citations',
    action: 'omit',
    semantic: 'operational',
    source: DOCUMENT_CITATIONS_FEATURE,
    target: 'uncited_answer',
    reason: `${target} cannot return a citation into a document, so the document is sent without asking for them and the answer carries none.`,
  };
}

export function isAnthropicCitation(annotation: Annotation): boolean {
  return annotation.type === 'provider_citation' && annotation.dialect === NAMESPACE;
}

export function replayedCitationIssues(request: CanonicalResponseRequest, code: `provider.${string}.replayed_citations_omitted`, target: string): FidelityIssue[] {
  const scan = (items: unknown, root: string): string[] => Array.isArray(items)
    ? (items as readonly InputItem[]).flatMap((item, index) => item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
      ? item.content.flatMap((part, partIndex) => part.type === 'output_text' && part.annotations.some(isAnthropicCitation) ? [`${root}[${index}].content[${partIndex}].annotations`] : [])
      : [])
    : [];
  const paths = [...scan(request.instructions, '$.instructions'), ...scan(request.input, '$.input')];
  if (paths.length === 0) return [];
  const replayed = counted(paths, 'one cited text is', (count) => `${count} cited texts are`);
  return [{ code, path: paths[0]!, feature: 'replayed citations', fidelity: 'lossless_transform', reason: `${target} takes no citations in history, so ${replayed} replayed without them.` }];
}

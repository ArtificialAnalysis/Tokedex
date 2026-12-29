import type { CanonicalResponse, FidelityDecision, FidelityDegradation, FidelityIssue, ModelStreamEvent } from '@tokedex/core/ir';
import { schemaFailureAsLength } from '../anthropic/schema-failure.js';
import { namedReason } from './termination.js';
import { undeliveredContentPaths, unknownMemberPaths } from './unknown-members.js';

const LOSS = 'provider.degradation.answer.';
const NOTE = 'provider.answer.';
const NAMES_LISTED = 8;

/** A complete answer, and what its provider said about it. */
export interface FinishedAnswer {
  readonly clientDialectId: string;
  readonly providerDialectId: string | undefined;
  readonly responses: readonly CanonicalResponse[];
  /** Whether the provider said what the call used, on the answer or on the call as a whole. */
  readonly usageReported: boolean;
  /** Types of the stream events nobody has named, as the provider wrote them. */
  readonly unknownEvents?: readonly string[];
}

/** What the client reads differently from what the provider said, and what it is told of but loses nothing by. */
export interface AnswerReport {
  readonly losses: readonly FidelityDegradation[];
  readonly notes: readonly FidelityIssue[];
}

/** The type of a stream event nobody has named. */
export function unknownEventType(event: ModelStreamEvent['event']): string | undefined {
  return event.type === 'opaque' ? event.nativeType : undefined;
}

/** A provider chose these names, and they leave in a response header of limited size. */
function listed(names: readonly string[]): readonly string[] {
  return [...new Set(names)].slice(0, NAMES_LISTED).map((name) => {
    const plain = name.replace(/[^\x20-\x7e]/g, '?');
    return plain.length > 96 ? `${plain.slice(0, 93)}...` : plain;
  });
}

/** How the reason ends when there are more names than the report lists. */
function unlisted(names: readonly string[]): string {
  const more = new Set(names).size - NAMES_LISTED;
  return more > 0 ? ` ${more} more ${more === 1 ? 'is' : 'are'} not listed.` : '';
}

/**
 * The report on an answer that is complete but said something nobody has
 * named or no client can be sent, or left its usage out. It was served and billed, so strict reports it
 * as best effort does. A client of the provider's own API reads an unknown stop
 * reason as the provider sent it, so it isn't told of that. Unknown members and
 * events are noted: content is never one of them, because an unknown kind of
 * content is refused.
 */
export function answerReport({ clientDialectId, providerDialectId, responses, usageReported, unknownEvents = [] }: FinishedAnswer): AnswerReport {
  const losses: FidelityDegradation[] = [];
  const notes: FidelityIssue[] = [];
  const sameApi = clientDialectId === providerDialectId;
  const replaced = responses.filter((response) => {
    const reason = response.termination?.reason;
    return reason !== namedReason(response) && !(sameApi && reason === 'unknown');
  });
  if (replaced.length > 0) {
    const target = replaced.map((response) => namedReason(response)!);
    losses.push({
      code: `${LOSS}stop_reason_replaced`,
      path: '$.termination',
      feature: 'stop reason',
      action: 'approximate',
      source: listed(replaced.map((response) => response.termination?.nativeReason ?? 'not stated')).join(', '),
      target: [...new Set(target)].join(', '),
      reason: replaced.every((response) => response.termination?.reason === 'tool_calls')
        ? 'The provider ended the answer to call a tool, but the answer holds no call, so it reads as one that ended normally.'
        : target.includes('length')
          ? 'The provider ended the answer early for a reason this API has no value for, so it reads as one that reached its length limit.'
          : 'The provider ended the answer for a reason this API has no value for, so it reads as one that ended normally. All of it is returned.',
    });
  }
  const undelivered = responses.flatMap(undeliveredContentPaths);
  if (undelivered.length > 0) losses.push({
    code: `${LOSS}content_omitted`,
    path: '$.output',
    relatedPaths: listed(undelivered),
    feature: 'answer content',
    action: 'omit',
    source: listed(undelivered).join(', '),
    reason: `The provider sent content that this answer has no place for, at the related paths of its answer. It is left out.${unlisted(undelivered)}`,
  });
  const members = responses.flatMap(unknownMemberPaths);
  if (members.length > 0) notes.push({
    code: `${NOTE}unknown_members`,
    path: '$.output',
    relatedPaths: listed(members),
    feature: 'provider members without a documented meaning',
    fidelity: 'native',
    reason: `The provider sent members that Tokedex does not know, at the related paths of its answer. They are left out.${unlisted(members)}`,
  });
  // A Responses client reads an unknown Responses event as the provider sent it.
  if (unknownEvents.length > 0 && !(sameApi && clientDialectId === 'openai.responses')) notes.push({
    code: `${NOTE}unknown_events`,
    path: '$.stream',
    feature: 'provider stream events without a documented meaning',
    fidelity: 'native',
    reason: `The provider sent stream events that Tokedex does not know: ${listed(unknownEvents).join(', ')}. They are left out.${unlisted(unknownEvents)}`,
  });
  // A Gemini client reads the counts Gemini gave, even too few of them to add up.
  const partlyCounted = sameApi && responses.some((response) => response.extensions?.['google.gemini']?.['usageMetadata'] !== undefined);
  if (!usageReported && !partlyCounted) {
    const zero = clientDialectId === 'anthropic.messages';
    losses.push({
      code: `${LOSS}usage_unknown`,
      path: '$.usage',
      feature: 'token usage',
      action: zero ? 'approximate' : 'omit',
      source: 'not reported',
      ...(zero ? { target: '0' } : {}),
      reason: zero
        ? 'The provider reported no token usage. Messages requires counts, so they read 0 and do not say what the answer used.'
        : 'The provider reported no token usage, so none is returned.',
    });
  }
  return { losses, notes };
}

/** Whether the report covers the answer itself, which a caller is told in every fidelity mode. */
export function reportsAnswer(report: FidelityDecision | undefined): boolean {
  return report?.degradations.some((loss) => loss.code === schemaFailureAsLength.code || loss.code.startsWith(LOSS)) === true
    || report?.issues?.some((note) => note.code?.startsWith(NOTE)) === true;
}

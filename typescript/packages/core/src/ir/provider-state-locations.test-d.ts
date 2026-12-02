// Provider replay state belongs to a small, explicit set of canonical
// carriers. These assertions make a future widening fail during test typing.

import type {
  InputContentPart,
  InputItem,
  InputTextPart,
  OutputContentPart,
  OutputItem,
  SummaryTextPart,
} from '@tokedex/core/ir';

const googleState = [{ type: 'google.thought_signature', signature: 'c2ln', encoding: 'base64' }] as const;
const openAIState = [{ type: 'openai.audio', audioId: 'audio_1' }] as const;
const anthropicState = [{ type: 'anthropic.thinking', signature: 'sig' }] as const;
const redactedState = [{ type: 'anthropic.redacted_thinking', data: 'opaque' }] as const;
const reasoningState = [{ type: 'openai.reasoning', itemId: 'rs_1' }] as const;

const validInputPart: InputContentPart = { type: 'input_text', text: 'hello' };
const validOutputPart: OutputContentPart = { type: 'output_text', text: 'hello', annotations: [] };
const validOutput: OutputItem = {
  type: 'function_call',
  id: 'call_1',
  assistantMessageId: 'message_1',
  callId: 'call_1',
  callIdSource: 'provider',
  name: 'lookup',
  arguments: '{}',
  providerState: googleState,
};
const validOutputAudio: OutputContentPart = { type: 'output_audio', providerState: openAIState };
const validReasoning: OutputItem = {
  type: 'reasoning', id: 'rs_1', assistantMessageId: 'message_1', content: [], summary: [], providerState: anthropicState,
};
const validRedactedReasoning: OutputItem = {
  type: 'reasoning', id: 'rs_2', assistantMessageId: 'message_1', content: [], summary: [], providerState: redactedState,
};
const validOpenAIReasoning: OutputItem = {
  type: 'reasoning', id: 'rs_3', assistantMessageId: 'message_1', content: [], summary: [], providerState: reasoningState,
};
void validInputPart;
void validOutputPart;
void validOutput;
void validOutputAudio;
void validReasoning;
void validRedactedReasoning;
void validOpenAIReasoning;

const untypedInputPart = { type: 'input_text' as const, text: 'hello', providerState: googleState };
const untypedSummary = { type: 'summary_text' as const, text: 'brief', providerState: googleState };

// @ts-expect-error provider state cannot be attached to an input content part, including non-fresh values
const rejectedInputPart: InputTextPart = untypedInputPart;
// @ts-expect-error provider state cannot be attached to a reasoning summary
const rejectedSummary: SummaryTextPart = untypedSummary;
// @ts-expect-error provider state cannot be attached to an input content part
const invalidInputPart: InputContentPart = {
  type: 'input_text', text: 'hello', providerState: undefined,
};
// @ts-expect-error provider state cannot be attached to an item reference
const invalidInputItem: InputItem = {
  type: 'item_reference', id: 'item_1', providerState: undefined,
};
// @ts-expect-error provider state cannot be attached to refusal content
const invalidOutputPart: OutputContentPart = {
  type: 'refusal', refusal: 'no', providerState: undefined,
};
// @ts-expect-error output text permits only Google thought signatures
const invalidCarrierState: OutputContentPart = {
  type: 'output_text', text: 'hello', annotations: [], providerState: openAIState,
};
void rejectedInputPart;
void rejectedSummary;
void invalidInputPart;
void invalidInputItem;
void invalidOutputPart;
void invalidCarrierState;

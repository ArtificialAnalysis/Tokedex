// Type-only test: `model` is intentionally absent from the public input
// surfaces because route.model is authoritative. If anyone reintroduces
// a `model` field on any of:
//   • StructuredOptions
//   • RunOptions
//   • ChatCallInput
//   • StreamCallInput
// this file stops compiling.

import type { ChatCallInput } from './chat.js';
import type { StreamCallInput } from './stream.js';
import type { StructuredOptions } from './structured.js';
import type { RunOptions } from './run.js';

// `'model' extends keyof T` is `true` only if T has a `model` key. We
// flip it: the type below resolves to `true` when `model` is ABSENT and
// to `never` when present, so the const assignment fails on regression.
type AssertNoModel<T> = 'model' extends keyof T ? never : true;

// ChatCallInput / StreamCallInput are `string | object`. The string arm
// has no keys; the object arm is where the assertion bites. Exclude<>
// peels off the string so `keyof` is meaningful.
type ChatInputObject = Exclude<ChatCallInput, string>;
type StreamInputObject = Exclude<StreamCallInput, string>;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _structuredHasNoModel: AssertNoModel<StructuredOptions<never>> = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _runHasNoModel: AssertNoModel<RunOptions> = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _chatInputHasNoModel: AssertNoModel<ChatInputObject> = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _streamInputHasNoModel: AssertNoModel<StreamInputObject> = true;

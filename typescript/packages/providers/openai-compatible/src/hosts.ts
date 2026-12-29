import { ownsProviderFileUrlScheme } from '@tokedex/codecs/internal/input-modalities';
import type { OpenAiChatHostConventions } from '@tokedex/codecs/openai-chat';

/**
 * The OpenAI-compatible hosts the catalogue reviewed. Each row is the one
 * place its wire conventions are written down: the trusted binding, the
 * catalogue projection, the Worker and the endpoint harness read it from
 * here, and a drift test checks the copies that cannot import it.
 */
export interface OpenAiCompatibleHost {
  /** The reviewed Provider id, which is also the host's slug in the AA database unless `databaseHostSlug` is set. */
  readonly providerId: string;
  /** The host's slug in the AA database, when it differs from `providerId`. Capture scope only; never projected. */
  readonly databaseHostSlug?: string;
  readonly displayName: string;
  /** Whether reviewed production catalogue authority may admit this host's models. */
  readonly catalogueAdmission: boolean;
  /**
   * The ProviderAPI origin, exactly as the catalogue records it. An account-scoped host's
   * origin is a template: each `{slot}` is filled from the environment variable `slotResolverRefs` names.
   */
  readonly origin: string;
  /** The account-scoped parts of a templated origin, as the catalogue's tenant slots state them. */
  readonly slots?: Readonly<Record<string, { readonly kind: 'host-label' | 'path-segment'; readonly pattern: string }>>;
  /** Where each slot's value comes from. Slot values are account identifiers, not secrets. */
  readonly slotResolverRefs?: Readonly<Record<string, { readonly kind: 'environment'; readonly reference: string }>>;
  /** What goes between the origin and `/chat/completions`. */
  readonly pathPrefix: string;
  /** The environment variable that holds the host's API key, or the secret half of a signing key. */
  readonly credential: string;
  /**
   * How the credential is presented when it is not a bearer key: an AWS SigV4
   * signature, whose access key id and session token come from the companion names,
   * or a Bedrock API key sent as a bearer token when the key pair is not set.
   */
  readonly authProfile?: {
    readonly type: 'aws-sigv4';
    readonly service: string;
    readonly accessKeyIdReference: string;
    readonly sessionTokenReference?: string;
    readonly bearerTokenReference?: string;
  } | {
    readonly type: 'snowflake-keypair-jwt';
    readonly header: 'authorization';
    readonly credentialFormat: 'pkcs8-pem.v1';
    readonly userReference: string;
    readonly tokenLifetimeSeconds: number;
    readonly refreshSkewSeconds: number;
  };
  /**
   * Where this host reads replayed reasoning from: an assistant-message
   * field, or `thinking-chunk` for a thinking chunk ahead of the text in the
   * assistant content, never a field, including a thinking-only list beside
   * `tool_calls`.
   */
  readonly reasoningReplayField: NonNullable<OpenAiChatHostConventions['reasoningReplayField']>;
  /** Host wire convention only. The selected deployment must separately admit search. */
  readonly webSearchTool?: NonNullable<OpenAiChatHostConventions['webSearchTool']>;
  /** The request field sent `true` so reasoning arrives in its own carrier, never inside the answer text. */
  readonly separateReasoningField?: NonNullable<OpenAiChatHostConventions['separateReasoningField']>;
  /** The request header the host's documentation names for keeping a conversation on one cache. */
  readonly promptCacheKeyHeader?: string;
  /** The host accepts a caller-scoped prompt_cache_key in its Chat request body. */
  readonly promptCacheKeyBody?: true;
  /** The host also serves OpenAI's Responses wire, at `<pathPrefix>/responses`. */
  readonly responses?: true;
  /** The host's prediction token counts are not OpenAI Predicted Outputs, so usage does not read them. */
  readonly predictionTokensNotPredictedOutputs?: true;
  /** The documented native field that carries the caller's output cap. */
  readonly maxTokensField?: NonNullable<OpenAiChatHostConventions['maxTokensField']>;
  /** The host refuses a named tool choice but honours `required`, so a named choice is sent as `required` over the named tool alone. */
  readonly namedToolChoiceAsRequired?: NonNullable<OpenAiChatHostConventions['namedToolChoiceAsRequired']>;
  /** The host does not honour `required` while it thinks, so it is refused unless reasoning effort is `none`; a named choice is sent. */
  readonly requiredToolChoiceRequiresReasoningOff?: NonNullable<OpenAiChatHostConventions['requiredToolChoiceRequiresReasoningOff']>;
  /** The host refuses `stop`, so a request with stop sequences is refused before sending. */
  readonly stopRefused?: NonNullable<OpenAiChatHostConventions['stopRefused']>;
  /** The host refuses a `none` tool choice, so such a choice is refused before sending. */
  readonly noneToolChoiceRefused?: NonNullable<OpenAiChatHostConventions['noneToolChoiceRefused']>;
  /** The host's `max_tokens` does not bound reasoning output, so a passthrough `max_tokens` is refused before sending. */
  readonly maxTokensDoesNotBoundReasoning?: NonNullable<OpenAiChatHostConventions['maxTokensDoesNotBoundReasoning']>;
  /** Family-attempt timeout for direct dials only. */
  readonly connectAttemptTimeoutMs?: number;
  /**
   * The audio and video parts this host's Chat wire documents. They are sent
   * only to a deployment whose reviewed authority binds audio or video input.
   */
  readonly mediaInput?: {
    readonly audio?: NonNullable<OpenAiChatHostConventions['audioInput']>;
    readonly video?: NonNullable<OpenAiChatHostConventions['videoInput']>;
  };
  /** The role instructions and developer input are sent as. */
  readonly instructionsRole?: NonNullable<OpenAiChatHostConventions['instructionsRole']>;
  /** The host reads each leading instruction as its own system turn, so several go as one. */
  readonly systemMessages?: 'merge-leading';
  /** The documented native field that carries a seed. */
  readonly seedField?: NonNullable<OpenAiChatHostConventions['seedField']>;
  /** The host is sent no `stream_options`. */
  readonly omitStreamOptions?: NonNullable<OpenAiChatHostConventions['omitStreamOptions']>;
  /** The host takes message content as a string only: text parts are joined, anything else is refused. */
  readonly stringMessageContent?: NonNullable<OpenAiChatHostConventions['stringMessageContent']>;
  /** Assistant content may be a list of `text` and `thinking` chunks; an explicit empty answer is kept. */
  readonly thinkingChunks?: NonNullable<OpenAiChatHostConventions['thinkingChunks']>;
  /** Native finish reasons the host documents beyond OpenAI's, and the termination each means. */
  readonly nativeFinishReasons?: NonNullable<OpenAiChatHostConventions['nativeFinishReasons']>;
  /** A call's arguments may arrive as the object itself. */
  readonly objectCallArguments?: NonNullable<OpenAiChatHostConventions['objectCallArguments']>;
  /**
   * The host's complete Chat request property list; its schemas refuse any
   * other field. It also refuses an inline PDF, non-text system content,
   * assistant refusals and tool-call `providerState`, and is sent no message name.
   */
  readonly requestFields?: readonly string[];
}

export const OPENAI_COMPATIBLE_HOSTS = Object.freeze([
  Object.freeze({
    providerId: 'xai',
    displayName: 'xAI',
    catalogueAdmission: true,
    origin: 'https://api.x.ai',
    pathPrefix: '/v1',
    credential: 'XAI_API_KEY',
    reasoningReplayField: 'reasoning_content',
    promptCacheKeyHeader: 'x-grok-conv-id',
    responses: true,
  }),
  Object.freeze({
    providerId: 'fireworks',
    displayName: 'Fireworks AI',
    catalogueAdmission: true,
    origin: 'https://api.fireworks.ai/inference',
    pathPrefix: '/v1',
    credential: 'FIREWORKS_API_KEY',
    reasoningReplayField: 'reasoning_content',
    promptCacheKeyHeader: 'x-session-affinity',
  }),
  Object.freeze({
    providerId: 'deepinfra',
    displayName: 'DeepInfra',
    catalogueAdmission: true,
    origin: 'https://api.deepinfra.com',
    pathPrefix: '/v1/openai',
    credential: 'DEEPINFRA_API_KEY',
    reasoningReplayField: 'reasoning_content',
    // DeepInfra accepts a session key in the Chat body: https://docs.deepinfra.com/chat/prompt-caching
    promptCacheKeyBody: true,
    // OpenAI's input_audio: bare base64 beside its format; a data URL is refused.
    mediaInput: Object.freeze({ audio: 'input-audio' }),
    // On 2026-12-09 Qwen3 Next 80B called Codex's tools in 14 of 20 replays with Codex's two
    // leading instructions as separate messages, and 31 of 32 with them joined into one.
    systemMessages: 'merge-leading',
  }),
  Object.freeze({
    providerId: 'novita',
    displayName: 'Novita',
    catalogueAdmission: true,
    origin: 'https://api.novita.ai',
    pathPrefix: '/openai/v1',
    credential: 'NOVITA_API_KEY',
    // Refused `developer` on 2026-12-09: "role developer is not allowed".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
    separateReasoningField: 'separate_reasoning',
    maxTokensField: 'max_tokens',
  }),
  // https://platform.minimax.io/docs/api-reference/text-chat-openai.md: the same key as its Messages API.
  // A live probe (2026-11-30) found reasoning in reasoning_content only with reasoning_split true (MiniMax-M3
  // otherwise puts it in think tags inside the content, and MiniMax-M3.1-Flash refuses false), a replayed
  // reasoning_content read back as input with no signature check, and MiniMax-M3 streams closing after their
  // finish without `data: [DONE]`, which the Chat client already accepts. It also bills a hidden prefix of
  // about 200 input tokens on every call, which the reported usage includes.
  Object.freeze({
    providerId: 'minimax',
    displayName: 'MiniMax',
    catalogueAdmission: true,
    origin: 'https://api.minimax.io',
    pathPrefix: '/v1',
    credential: 'MINIMAX_API_KEY',
    reasoningReplayField: 'reasoning_content',
    separateReasoningField: 'reasoning_split',
  }),
  Object.freeze({
    providerId: 'deepseek',
    webSearchTool: 'deepseek_web_search',
    displayName: 'DeepSeek',
    catalogueAdmission: true,
    origin: 'https://api.deepseek.com',
    pathPrefix: '/v1',
    credential: 'DEEPSEEK_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  Object.freeze({
    providerId: 'stepfun',
    displayName: 'StepFun',
    catalogueAdmission: true,
    origin: 'https://api.stepfun.ai',
    pathPrefix: '/v1',
    credential: 'STEPFUN_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  Object.freeze({
    providerId: 'xiaomi',
    webSearchTool: 'web_search',
    displayName: 'Xiaomi',
    catalogueAdmission: true,
    origin: 'https://api.xiaomimimo.com',
    pathPrefix: '/v1',
    credential: 'XIAOMI_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
    // https://mimo.mi.com/docs/en-US/quick-start/usage-guide/multimodal-understanding/audio-understanding
    // (input_audio data as a data URL, no format) and .../video-understanding (video_url).
    mediaInput: Object.freeze({ audio: 'input-audio-data-url', video: 'video-url' }),
  }),
  Object.freeze({
    providerId: 'zai',
    displayName: 'Z.ai',
    catalogueAdmission: true,
    origin: 'https://api.z.ai',
    pathPrefix: '/api/paas/v4',
    credential: 'ZAI_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
    connectAttemptTimeoutMs: 2500,
  }),
  Object.freeze({
    providerId: 'coreweave',
    displayName: 'CoreWeave',
    catalogueAdmission: true,
    origin: 'https://api.inference.wandb.ai',
    pathPrefix: '/v1',
    credential: 'COREWEAVE_API_KEY',
    // Refused `developer` on 2026-12-10: "Unexpected message role" (Qwen3.6 35B A3B's chat template).
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
  }),
  Object.freeze({
    providerId: 'kimi',
    displayName: 'Moonshot AI',
    catalogueAdmission: true,
    origin: 'https://api.moonshot.ai',
    pathPrefix: '/v1',
    credential: 'MOONSHOT_API_KEY',
    // Refused `developer` on 2026-12-09: "role 'developer' is not allowed".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
    // Live on 2026-10-30, Moonshot refused a named choice with "tool_choice
    // 'specified' is incompatible with thinking enabled", even with thinking
    // turned off, and answered every `required` with a call.
    namedToolChoiceAsRequired: true,
  }),
  Object.freeze({
    providerId: 'baseten',
    displayName: 'Baseten',
    catalogueAdmission: true,
    origin: 'https://inference.baseten.co',
    pathPrefix: '/v1',
    credential: 'BASETEN_API_KEY',
    reasoningReplayField: 'reasoning_content',
    promptCacheKeyHeader: 'x-session-affinity',
    maxTokensField: 'max_tokens',
    predictionTokensNotPredictedOutputs: true,
    // https://dev.meta.ai/docs/muse-spark-open/deploy: image_url, audio_url and video_url parts.
    mediaInput: Object.freeze({ audio: 'audio-url', video: 'video-url' }),
  }),
  Object.freeze({
    providerId: 'togetherai',
    displayName: 'Together',
    catalogueAdmission: true,
    origin: 'https://api.together.ai',
    pathPrefix: '/v1',
    credential: 'TOGETHERAI_API_KEY',
    promptCacheKeyBody: true,
    // Refused `developer` on 2026-12-09: "Unexpected message role (Qwen3.5 9B's chat template)".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
  }),
  Object.freeze({
    providerId: 'wafer',
    displayName: 'Wafer',
    catalogueAdmission: true,
    origin: 'https://pass.wafer.ai',
    pathPrefix: '/v1',
    credential: 'WAFER_API_KEY',
    // On 2026-12-14 Qwen3.8 refused developer turns and a second system
    // message. All three Wafer deployments accepted one leading system turn.
    instructionsRole: 'system',
    systemMessages: 'merge-leading',
    reasoningReplayField: 'reasoning_content',
  }),
  Object.freeze({
    providerId: 'digitalocean',
    webSearchTool: 'orchestrated',
    displayName: 'DigitalOcean',
    catalogueAdmission: true,
    origin: 'https://inference.do-ai.run',
    pathPrefix: '/v1',
    credential: 'DIGITALOCEAN_API_KEY',
    promptCacheKeyBody: true,
    reasoningReplayField: 'reasoning_content',
  }),
  Object.freeze({
    providerId: 'nebius',
    displayName: 'Nebius',
    catalogueAdmission: true,
    origin: 'https://api.tokenfactory.nebius.com',
    pathPrefix: '/v1',
    credential: 'NEBIUS_API_KEY',
    // Refused `developer` on 2026-12-09: "Input should be 'system', 'user', 'assistant' or 'tool'".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
  }),
  Object.freeze({
    providerId: 'siliconflow',
    displayName: 'SiliconFlow',
    catalogueAdmission: true,
    origin: 'https://api.siliconflow.com',
    pathPrefix: '/v1',
    credential: 'SILICONFLOW_API_KEY',
    // Refused `developer` on 2026-12-10: "Input tag 'developer' found using 'role' does not match".
    instructionsRole: 'system',
    // Refused a second leading system message that day: "System message must be at the beginning".
    systemMessages: 'merge-leading',
    reasoningReplayField: 'reasoning_content',
    // max_tokens bounds reasoning on Kimi K3.1 Pro.
    maxTokensField: 'max_tokens',
  }),
  // From https://docs.mistral.ai/openapi.yaml and https://docs.mistral.ai/inference/conversations/reasoning.
  // Own-key transport only: Mistral's terms need its written authorisation before third parties get access.
  Object.freeze({
    providerId: 'mistral',
    displayName: 'Mistral',
    // Admitted for callers' own keys only: Mistral's terms need its written
    // authorisation before a third party resells access, so its catalogue models
    // are served with the caller's MISTRAL_API_KEY, never AA's.
    catalogueAdmission: true,
    origin: 'https://api.mistral.ai',
    pathPrefix: '/v1',
    credential: 'MISTRAL_API_KEY',
    reasoningReplayField: 'thinking-chunk',
    maxTokensField: 'max_tokens',
    instructionsRole: 'system',
    seedField: 'random_seed',
    omitStreamOptions: true,
    thinkingChunks: true,
    nativeFinishReasons: Object.freeze({ model_length: 'length', error: 'error' }),
    objectCallArguments: true,
    // ChatCompletionRequest's properties.
    requestFields: Object.freeze([
      'model', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed', 'metadata', 'messages', 'response_format',
      'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens', 'repetition_penalty', 'top_k', 'logprobs',
      'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n', 'prediction', 'parallel_tool_calls', 'reasoning_effort',
      'prompt_mode', 'guardrails', 'prompt_cache_key', 'service_tier', 'safe_prompt',
    ]),
  }),
  Object.freeze({
    providerId: 'parasail',
    displayName: 'Parasail',
    catalogueAdmission: true,
    origin: 'https://api.parasail.io',
    pathPrefix: '/v1',
    credential: 'PARASAIL_API_KEY',
    // Refused `developer` on 2026-12-10: "Unknown message role 'developer'" (Kimi K3.1 Pro's chat template).
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  Object.freeze({
    providerId: 'gmi',
    displayName: 'GMI Cloud',
    catalogueAdmission: true,
    origin: 'https://api.gmi-serving.com',
    pathPrefix: '/v1',
    credential: 'GMI_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  Object.freeze({
    providerId: 'makora',
    displayName: 'Makora',
    catalogueAdmission: true,
    origin: 'https://inference.makora.com',
    pathPrefix: '/v1',
    credential: 'MAKORA_API_KEY',
    // Answered a `developer` message without following it on 2026-12-17 (DeepSeek V4.1 Flash 1214).
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
  }),
  Object.freeze({
    providerId: 'crusoe',
    displayName: 'Crusoe',
    catalogueAdmission: true,
    origin: 'https://managed-inference-api-proxy.crusoecloud.com',
    pathPrefix: '/v1',
    credential: 'CRUSOE_API_KEY',
    // Dropped a `developer` message from DeepSeek V4.1 Flash 1214's prompt on 2026-12-18;
    // GLM-5.3 Flash followed it either way.
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
  }),
  Object.freeze({
    providerId: 'alibaba',
    databaseHostSlug: 'alibaba_cloud',
    displayName: 'Alibaba Cloud Model Studio',
    catalogueAdmission: true,
    // Standard pay-as-you-go keys only: Coding Plan and Token Plan keys belong to other hosts.
    origin: 'https://dashscope-intl.aliyuncs.com',
    pathPrefix: '/compatible-mode/v1',
    credential: 'DASHSCOPE_API_KEY',
    // Refused `developer` on 2026-12-09: "developer is not one of ['system', ...]".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
    // A `required` choice with thinking on was refused with a 400 on 2026-11-14,
    // and on 2026-11-27 was silently ignored (200, plain text, no tool call);
    // effort `none` turns thinking off and the choice is then honoured. A named
    // choice was honoured with thinking on, so it is sent as asked.
    requiredToolChoiceRequiresReasoningOff: true,
    // Live on 2026-11-14, `max_tokens: 16` returned 58 completion tokens (38 of
    // them reasoning) while `max_completion_tokens: 16` returned 16, so the cap
    // is only ever sent as max_completion_tokens.
    maxTokensDoesNotBoundReasoning: true,
  }),
  // Hosts that document `max_completion_tokens` (alone or beside `max_tokens`), or no cap field, keep the default.
  // https://developers.bitdeer.ai/docs/api/bitdeer-llm/text-generation/create-chat-completion
  Object.freeze({
    providerId: 'bitdeer',
    displayName: 'Bitdeer',
    catalogueAdmission: true,
    origin: 'https://api-inference.bitdeer.ai',
    pathPrefix: '/v1',
    credential: 'BITDEER_API_KEY',
    reasoningReplayField: 'reasoning_content',
  }),
  // https://inference-docs.cerebras.ai/api-reference/chat-completions: reasoning in `message.reasoning`.
  Object.freeze({
    providerId: 'cerebras',
    displayName: 'Cerebras',
    catalogueAdmission: true,
    origin: 'https://api.cerebras.ai',
    pathPrefix: '/v1',
    credential: 'CEREBRAS_API_KEY',
    reasoningReplayField: 'reasoning',
  }),
  // https://docs.celeris.ai/quickstart and https://docs.celeris.ai/making-requests: the model is in the path,
  // reasoning comes back in `message.reasoning`, and the cap is `max_tokens`.
  Object.freeze({
    providerId: 'celeris',
    displayName: 'Celeris',
    catalogueAdmission: true,
    origin: 'https://inference.celeris.ai',
    pathPrefix: '/celeris-1/v1',
    credential: 'CELERIS_API_KEY',
    reasoningReplayField: 'reasoning',
    maxTokensField: 'max_tokens',
  }),
  // https://console.groq.com/docs/api-reference and https://console.groq.com/docs/reasoning: reasoning in `message.reasoning`.
  Object.freeze({
    providerId: 'groq',
    displayName: 'Groq',
    catalogueAdmission: true,
    origin: 'https://api.groq.com',
    pathPrefix: '/openai/v1',
    credential: 'GROQ_API_KEY',
    reasoningReplayField: 'reasoning',
  }),
  // https://docs.compactif.ai/api_reference/: `max_tokens` is legacy; reasoning in `reasoning`.
  Object.freeze({
    providerId: 'multiverse-computing',
    displayName: 'Multiverse Computing',
    catalogueAdmission: true,
    origin: 'https://api.compactif.ai',
    pathPrefix: '/v1',
    credential: 'COMPACTIFAI_API_KEY',
    reasoningReplayField: 'reasoning',
  }),
  // https://docs.sambanova.ai/docs/api-reference/chat-completions/create-chat-based-completion.md: reasoning comes
  // back in `reasoning`, but a replayed turn is read only from `reasoning_content`. On GLM-5.3, reasoning replayed as
  // `reasoning_content` raised the next turn's prompt tokens by its length; replayed as `reasoning`, it left them as if
  // nothing had been sent.
  Object.freeze({
    providerId: 'sambanova',
    displayName: 'SambaNova',
    catalogueAdmission: true,
    origin: 'https://api.sambanova.ai',
    pathPrefix: '/v1',
    credential: 'SAMBANOVA_API_KEY',
    reasoningReplayField: 'reasoning_content',
  }),
  // https://www.scaleway.com/en/docs/generative-apis/api-cli/using-generative-apis/ (the default Project's path).
  // Replay stays reasoning_content, the field Scaleway's reasoning how-to reads on a buffered gpt-oss-120b message.
  // A live gpt-oss-120b response carried message.reasoning instead, and the how-to's streamed Qwen example uses
  // delta.reasoning. TypeScript's decoder reads either; Rust's buffered Chat decoder reads only reasoning_content, so a
  // gpt-oss-120b message's reasoning is dropped there until more models are checked.
  Object.freeze({
    providerId: 'scaleway',
    displayName: 'Scaleway',
    catalogueAdmission: true,
    origin: 'https://api.scaleway.ai',
    pathPrefix: '/v1',
    credential: 'SCW_SECRET_KEY',
    reasoningReplayField: 'reasoning_content',
  }),
  // https://tinker-docs.thinkingmachines.ai/tinker/compatible-apis/openai/
  Object.freeze({
    providerId: 'thinking-machines',
    displayName: 'Thinking Machines',
    catalogueAdmission: true,
    origin: 'https://tinker.thinkingmachines.dev',
    pathPrefix: '/services/tinker-prod/oai/api/v1',
    credential: 'TINKER_API_KEY',
    // Refused `developer` on 2026-12-09: "Input should be 'system', 'user', 'assistant' or 'tool'".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
  }),
  // Hosts whose Chat reference names only `max_tokens`.
  // https://platform.publicai.co/api/~schemas: ChatCompletionRequest's output cap is `max_tokens`.
  Object.freeze({
    providerId: 'public-ai',
    displayName: 'Public AI',
    catalogueAdmission: true,
    origin: 'https://api.publicai.co',
    pathPrefix: '/v1',
    credential: 'PUBLIC_AI_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://wiki.agnes-ai.com/en/docs/quickstart.md
  Object.freeze({
    providerId: 'agnes-ng',
    displayName: 'Agnes AI',
    catalogueAdmission: true,
    origin: 'https://apihub.agnes-ai.com',
    pathPrefix: '/v1',
    credential: 'AGNES_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://docs.arcee.ai/api-reference/chat-completion.md (the quick start's /api/v1 prefix)
  Object.freeze({
    providerId: 'arcee',
    displayName: 'Arcee',
    catalogueAdmission: true,
    origin: 'https://api.arcee.ai',
    pathPrefix: '/api/v1',
    credential: 'ARCEE_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://friendli.ai/docs/openapi/serverless/chat-completions
  Object.freeze({
    providerId: 'friendli-ai',
    displayName: 'FriendliAI',
    catalogueAdmission: true,
    origin: 'https://api.friendli.ai',
    pathPrefix: '/serverless/v1',
    credential: 'FRIENDLI_AI_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://hyperbolic.ai/docs/inference/text-apis.md
  Object.freeze({
    providerId: 'hyperbolic',
    displayName: 'Hyperbolic',
    catalogueAdmission: true,
    origin: 'https://api.hyperbolic.ai',
    pathPrefix: '/inference/v1',
    credential: 'HYPERBOLIC_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://platform.inco.ai/docs (quickstart: base URL https://api.inco.ai/v1; #reasoning)
  Object.freeze({
    providerId: 'inco',
    displayName: 'Inco',
    catalogueAdmission: true,
    origin: 'https://api.inco.ai',
    pathPrefix: '/v1',
    credential: 'INCO_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://www.tencentcloud.com/document/product/1300/78939 (international quick start: base URL https://tokenhub-intl.tencentcloudmaas.com/v1)
  Object.freeze({
    providerId: 'tencent',
    displayName: 'Tencent',
    catalogueAdmission: true,
    origin: 'https://tokenhub-intl.tencentcloudmaas.com',
    pathPrefix: '/v1',
    credential: 'TENCENT_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://docs.liquid.ai/api/reference/chat/chat-completions.md
  Object.freeze({
    providerId: 'liquid-ai',
    displayName: 'Liquid AI',
    catalogueAdmission: true,
    origin: 'https://api.liquid.ai',
    pathPrefix: '/openai/v1',
    credential: 'LIQUID_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://dev.meta.ai/docs/protocols/chat-completions: reasoning stays
  // private, reasoning_content comes back empty and Chat Completions does not
  // carry reasoning across turns (https://dev.meta.ai/docs/reasoning). The
  // cap goes in max_completion_tokens, the default; max_tokens is deprecated.
  // Meta answers 400 to `stop`, as a string or a list, and to a `none`
  // tool_choice, so both are refused before sending.
  Object.freeze({
    providerId: 'meta',
    displayName: 'Meta',
    catalogueAdmission: true,
    origin: 'https://api.meta.ai',
    pathPrefix: '/v1',
    credential: 'META_API_KEY',
    reasoningReplayField: 'reasoning_content',
    stopRefused: true,
    noneToolChoiceRefused: true,
  }),
  // https://docs.modular.com/api/inference/create-chat-completion.md
  Object.freeze({
    providerId: 'modular',
    displayName: 'Modular',
    catalogueAdmission: true,
    origin: 'https://api.modular.com',
    pathPrefix: '/v1',
    credential: 'MODULAR_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://docs.reka.ai/chat/api-reference/create-chat-completion.md
  Object.freeze({
    providerId: 'reka-ai',
    displayName: 'Reka AI',
    catalogueAdmission: true,
    origin: 'https://api.reka.ai',
    pathPrefix: '/v1',
    credential: 'REKA_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // https://docs.sarvam.ai/api-reference/chat/chat-completions-v1.md (Bearer is accepted beside api-subscription-key)
  Object.freeze({
    providerId: 'sarvam',
    displayName: 'Sarvam AI',
    catalogueAdmission: true,
    origin: 'https://api.sarvam.ai',
    pathPrefix: '/v1',
    credential: 'SARVAM_API_KEY',
    // Refused `developer` on 2026-12-09: "Invalid role 'developer'".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
    // Sarvam's schema refuses a content list: "Input should be a valid string".
    stringMessageContent: true,
  }),
  // https://console.upstage.ai/api/chat: reasoning in `message.reasoning`
  Object.freeze({
    providerId: 'upstage',
    displayName: 'Upstage',
    catalogueAdmission: true,
    origin: 'https://api.upstage.ai',
    pathPrefix: '/v1',
    credential: 'UPSTAGE_API_KEY',
    // Refused `developer` on 2026-12-09: "The 'role' value 'developer' must be one of ['system', ...]".
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning',
    maxTokensField: 'max_tokens',
  }),
  // https://docs.verda.com/inference/openai-compatibility/: reasoning in `message.reasoning_content`,
  // and `max_tokens` caps reasoning and answer together.
  Object.freeze({
    providerId: 'verda',
    displayName: 'Verda',
    catalogueAdmission: true,
    origin: 'https://inference.verda.com',
    pathPrefix: '/v1',
    credential: 'VERDA_API_KEY',
    reasoningReplayField: 'reasoning_content',
    maxTokensField: 'max_tokens',
  }),
  // Account-scoped hosts: the origin is a template the deployment's tenant slots fill.
  // https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/. Its SDK example reads
  // CLOUDFLARE_API_KEY, but wrangler reads that name and CLOUDFLARE_ACCOUNT_ID for its own auth, so the
  // provider's credential and account slot take Workers AI names that a wrangler shell never holds.
  Object.freeze({
    providerId: 'cloudflare',
    displayName: 'Cloudflare Workers AI',
    catalogueAdmission: true,
    origin: 'https://api.cloudflare.com/client/v4/accounts/{account}/ai',
    pathPrefix: '/v1',
    credential: 'CLOUDFLARE_WORKERS_AI_API_KEY',
    reasoningReplayField: 'reasoning_content',
    slots: Object.freeze({ account: Object.freeze({ kind: 'path-segment', pattern: '^[0-9a-f]{32}$' }) }),
    slotResolverRefs: Object.freeze({ account: Object.freeze({ kind: 'environment', reference: 'CLOUDFLARE_WORKERS_AI_ACCOUNT_ID' }) }),
  }),
  // https://learn.microsoft.com/en-us/azure/foundry/how-to/model-inference-to-openai-migration: the v1 Chat
  // API on a Foundry resource takes the key as a Bearer token; the model is the deployment name.
  Object.freeze({
    providerId: 'azure',
    displayName: 'Azure',
    catalogueAdmission: true,
    origin: 'https://{resource}.services.ai.azure.com/openai',
    pathPrefix: '/v1',
    credential: 'AZURE_API_KEY',
    reasoningReplayField: 'reasoning_content',
    slots: Object.freeze({ resource: Object.freeze({ kind: 'host-label', pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }) }),
    slotResolverRefs: Object.freeze({ resource: Object.freeze({ kind: 'environment', reference: 'AZURE_RESOURCE_NAME' }) }),
  }),
  // https://docs.databricks.com/aws/en/machine-learning/foundation-model-apis/supported-models: the AI gateway's
  // OpenAI-compatible Chat API at https://<workspace-name>.cloud.databricks.com/ai-gateway/mlflow/v1, on the
  // host, token and model names of the Messages row. It takes a Unity Catalog model service's name
  // (`system.ai.<model>`). The older /serving-endpoints route took serving endpoint names; the gateway refused
  // one with a 403 on 2026-12-28 ("is no longer available. Use Unity Catalog model services."). AWS workspaces
  // only: the slot is the workspace's instance name (its own host label), so the host stays under
  // cloud.databricks.com.
  Object.freeze({
    providerId: 'databricks',
    displayName: 'Databricks',
    catalogueAdmission: true,
    origin: 'https://{instance}.cloud.databricks.com',
    pathPrefix: '/ai-gateway/mlflow/v1',
    credential: 'DATABRICKS_API_KEY',
    reasoningReplayField: 'reasoning_content',
    // On 2026-12-28 a `required` choice with thinking on returned text and no call (200); effort `none` made
    // the call. A named choice was honoured with thinking on, so it is sent as asked.
    requiredToolChoiceRequiresReasoningOff: true,
    slots: Object.freeze({ instance: Object.freeze({ kind: 'host-label', pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }) }),
    slotResolverRefs: Object.freeze({ instance: Object.freeze({ kind: 'environment', reference: 'DATABRICKS_WORKSPACE' }) }),
  }),
  // https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-mantle.html: OpenAI Chat at
  // https://bedrock-mantle.{region}.api.aws/v1 ("most models are served under /v1"), with a Bedrock API key or
  // AWS credentials (SigV4), signed for service bedrock-mantle. The key pair signs when it is set; otherwise the
  // API key is sent as a bearer token (https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys-use.html)
  // (https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-managed-agents-openai-troubleshooting.html). The
  // names are Bedrock's own, never the ambient AWS_* names a host's SDKs and KMS custody read. AWS serves some
  // models under /openai/v1 instead and refuses them here ("isn't supported on this route"); such a model needs its
  // own row. A live probe of gpt-oss-120b found its reasoning in `message.reasoning` and in the stream's deltas,
  // a replayed `reasoning` accepted on the next turn, and `max_completion_tokens` bounding reasoning output.
  Object.freeze({
    providerId: 'amazon-bedrock',
    // The database's host for every Bedrock route, so a scoped extract can capture it.
    databaseHostSlug: 'amazon_bedrock',
    displayName: 'Amazon Bedrock',
    catalogueAdmission: true,
    origin: 'https://bedrock-mantle.{region}.api.aws',
    pathPrefix: '/v1',
    credential: 'AWS_BEDROCK_SECRET_ACCESS_KEY',
    authProfile: Object.freeze({
      type: 'aws-sigv4', service: 'bedrock-mantle',
      accessKeyIdReference: 'AWS_BEDROCK_ACCESS_KEY_ID', sessionTokenReference: 'AWS_BEDROCK_SESSION_TOKEN',
      bearerTokenReference: 'AWS_BEDROCK_API_KEY',
    }),
    // Refused `developer` on 2026-12-10: "Unknown message role: developer" (Ministral 3's chat template).
    instructionsRole: 'system',
    reasoningReplayField: 'reasoning',
    slots: Object.freeze({ region: Object.freeze({ kind: 'host-label', pattern: '^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$' }) }),
    slotResolverRefs: Object.freeze({ region: Object.freeze({ kind: 'environment', reference: 'AWS_BEDROCK_REGION' }) }),
  }),
  // https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-rest-api: Cortex's OpenAI Chat at
  // https://<account_identifier>.snowflakecomputing.com/api/v2/cortex/v1, authenticated with a key-pair JWT
  // (https://docs.snowflake.com/en/developer-guide/sql-api/authenticating). Org-account identifiers only,
  // with an account name's underscores spelled as hyphens (admin-account-identifier); legacy locators,
  // China and PrivateLink hosts are out. `max_tokens` is an error there, so the cap is `max_completion_tokens`.
  // Claude returns OpenRouter-style `reasoning`; no reasoning replay, cache or per-family claim is made here:
  // those are catalogue behaviors, admitted only on wire evidence. Transport only until QA.
  Object.freeze({
    providerId: 'snowflake',
    displayName: 'Snowflake',
    catalogueAdmission: false,
    origin: 'https://{account}.snowflakecomputing.com/api/v2/cortex',
    pathPrefix: '/v1',
    credential: 'SNOWFLAKE_PRIVATE_KEY',
    authProfile: Object.freeze({
      type: 'snowflake-keypair-jwt', header: 'authorization', credentialFormat: 'pkcs8-pem.v1',
      userReference: 'SNOWFLAKE_USER', tokenLifetimeSeconds: 3600, refreshSkewSeconds: 300,
    }),
    reasoningReplayField: 'reasoning',
    maxTokensField: 'max_completion_tokens',
    slots: Object.freeze({ account: Object.freeze({ kind: 'host-label', pattern: '^[a-z][a-z0-9]*-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$' }) }),
    slotResolverRefs: Object.freeze({ account: Object.freeze({ kind: 'environment', reference: 'SNOWFLAKE_ACCOUNT' }) }),
  }),
] as const satisfies readonly OpenAiCompatibleHost[]);

export type OpenAiCompatibleCredential = (typeof OPENAI_COMPATIBLE_HOSTS)[number]['credential'];
export type OpenAiCompatibleHostId = (typeof OPENAI_COMPATIBLE_HOSTS)[number]['providerId'];

export function openAiCompatibleHost(providerId: string): OpenAiCompatibleHost | undefined {
  return OPENAI_COMPATIBLE_HOSTS.find((host) => host.providerId === providerId);
}

/**
 * The reviewed host row an operator-declared Chat model's base URL names. That
 * model's client adds `/v1`, so the row whose origin and path prefix equal the
 * base plus `/v1` is the same server. A templated row never matches, since its
 * origin is a template.
 */
export function openAiCompatibleHostAtBase(baseUrl: string, hosts: readonly OpenAiCompatibleHost[] = OPENAI_COMPATIBLE_HOSTS): OpenAiCompatibleHost | undefined {
  const served = `${baseUrl.replace(/\/+$/u, '').replace(/\/v1$/u, '')}/v1`;
  return hosts.find((host) => host.slots === undefined && `${host.origin}${host.pathPrefix ?? '/v1'}` === served);
}

/**
 * The wire conventions every reviewed host is sent with, and its own row's.
 * A compiled deployment can review an operator-named host, which has no row.
 */
export function reviewedHostConventions(host: OpenAiCompatibleHost | undefined): OpenAiChatHostConventions {
  return {
    plainReasoningEnvelope: true,
    replayReasoningContentEcho: true,
    customToolsAsStringFunctions: true,
    omitPromptCacheHint: true,
    ...(host?.promptCacheKeyBody === undefined ? {} : { promptCacheKeyBody: host.promptCacheKeyBody }),
    ...(host?.promptCacheKeyHeader === undefined ? {} : { promptCacheKeyHeader: host.promptCacheKeyHeader }),
    ...(host?.reasoningReplayField === undefined ? {} : { reasoningReplayField: host.reasoningReplayField }),
    ...(host?.webSearchTool === undefined ? {} : { webSearchTool: host.webSearchTool }),
    ...(host?.instructionsRole === undefined ? {} : { instructionsRole: host.instructionsRole }),
    ...(host?.systemMessages === undefined ? {} : { systemMessages: host.systemMessages }),
    ...(host?.seedField === undefined ? {} : { seedField: host.seedField }),
    ...(host?.omitStreamOptions === undefined ? {} : { omitStreamOptions: host.omitStreamOptions }),
    ...(host?.stringMessageContent === undefined ? {} : { stringMessageContent: host.stringMessageContent }),
    ...(host?.thinkingChunks === undefined ? {} : { thinkingChunks: host.thinkingChunks }),
    ...(host?.nativeFinishReasons === undefined ? {} : { nativeFinishReasons: host.nativeFinishReasons }),
    ...(host?.objectCallArguments === undefined ? {} : { objectCallArguments: host.objectCallArguments }),
    ...(host?.requestFields === undefined ? {} : { requestFields: { hostName: host.displayName, fields: host.requestFields } }),
    ...(host?.separateReasoningField === undefined ? {} : { separateReasoningField: host.separateReasoningField }),
    ...(host?.maxTokensField === undefined ? {} : { maxTokensField: host.maxTokensField }),
    ...(host?.namedToolChoiceAsRequired === undefined ? {} : { namedToolChoiceAsRequired: host.namedToolChoiceAsRequired }),
    ...(host?.requiredToolChoiceRequiresReasoningOff === undefined
      ? {}
      : { requiredToolChoiceRequiresReasoningOff: host.requiredToolChoiceRequiresReasoningOff }),
    ...(host?.maxTokensDoesNotBoundReasoning === undefined ? {} : { maxTokensDoesNotBoundReasoning: host.maxTokensDoesNotBoundReasoning }),
    ...(host?.stopRefused === undefined ? {} : { stopRefused: host.stopRefused }),
    ...(host?.noneToolChoiceRefused === undefined ? {} : { noneToolChoiceRefused: host.noneToolChoiceRefused }),
    ...(host !== undefined && ownsProviderFileUrlScheme(host.providerId) ? { fileReferences: host.providerId } : {}),
    ...(host?.predictionTokensNotPredictedOutputs === undefined
      ? {}
      : { predictionTokensNotPredictedOutputs: host.predictionTokensNotPredictedOutputs }),
  };
}

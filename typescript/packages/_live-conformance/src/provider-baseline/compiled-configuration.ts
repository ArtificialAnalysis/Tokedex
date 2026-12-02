// Historical identity declarations only. These do not admit current runtime configuration.
export const PROVIDER_BASELINE_COMPILED_IDENTITY = Object.freeze({
  reviewedSourceDigest: 'sha256:b396943afa004276da100949231c0b86fb296a12aec4a5f40c3fbd70e2a2701e',
  revision: 'sha256:5510fd93160e6bc4bed4dbd35b7562f4826c7d998aa000167aaa1617c95dcd86',
  contentDigest: 'sha256:46a8c052bbe2d217b2c14f12320ae5ae53881b40ec2ff784df13f6e0c6c21ce6',
  tenantId: 'provider-baseline-openai-anthropic-google-fixture',
});

export const PROVIDER_BASELINE_ROUTE_SELECTORS = Object.freeze([
  Object.freeze({
    routeId: 'anthropic.messages',
    deploymentId: 'anthropic-messages--claude-sonnet-5--default',
    providerId: 'anthropic',
    providerApiId: 'anthropic-messages',
    modelId: 'claude-sonnet-5',
    operationId: 'chat.completions',
  }),
  Object.freeze({
    routeId: 'google.generate-content',
    deploymentId: 'google-generate-content--gemini-2.5-flash--default',
    providerId: 'google',
    providerApiId: 'google-generate-content',
    modelId: 'gemini-2.5-flash',
    operationId: 'chat.completions',
  }),
  Object.freeze({
    routeId: 'openai.chat-completions',
    deploymentId: 'openai-chat-completions--gpt-5.6-luna--default',
    providerId: 'openai',
    providerApiId: 'openai-chat-completions',
    modelId: 'gpt-5.6-luna',
    operationId: 'chat.completions',
  }),
  Object.freeze({
    routeId: 'openai.responses',
    deploymentId: 'openai-responses--gpt-5.6-luna--default',
    providerId: 'openai',
    providerApiId: 'openai-responses',
    modelId: 'gpt-5.6-luna',
    operationId: 'responses',
  }),
] as const);

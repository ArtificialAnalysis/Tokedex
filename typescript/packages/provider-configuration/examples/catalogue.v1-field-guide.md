# Catalogue v1 field guide

Prose companion to `compiled.annotated.v1.jsonc`, the annotated example of a
generated catalogue file. The production file is
`typescript/catalogue/production/expected/compiled.v1.json`; the example excerpts
the test catalogue, `typescript/catalogue/test/expected/compiled.v1.json`, which
has the same shape but synthetic models, offerings, prices and scores (every
model id starts with `fixture-`). There is one section here per section of that
file; between them they account for every field the file contains.

Read the two together: the example shows a faithful excerpt of the test
catalogue with a one-line comment on each field, and the table here is the flat index of every
field path in that artifact. Fields listed are required within their selected
variant unless the row says otherwise. Unknown fields reject.

Array elements are written `[]`, so `endpoints[].routes[].operationId` is the
operation ID of one route of one Endpoint.

Coverage is enforced, not aspirational: a test walks the generated artifacts,
collects their field paths, and fails if a path is missing from the annotated
example or from this guide — or if either one names a field that no longer
exists. Regenerating the catalogue with a new field therefore fails the check
until the field is documented in both places.

## The catalogue

Reviewed facts about who serves which model through which API. It carries no
tenant, credential or deployment decision, which is why it is the artifact
that can be shared.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `authoring.catalogue` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `authoring.catalogue`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the portable catalogue boundary so readers never have to guess its shape. |
| `revisionInputs` | Why this catalogue revision exists. |
| `revisionInputs.kind` | Whether the revision was projected from source records or selected out of an existing catalogue. |
| `revisionInputs.sourceSnapshotDigest` | The reviewed source snapshot the projection read. |
| `revisionInputs.selectorDigest` | The selector that decided what the projection kept. |
| `revisionInputs.sourceCatalogueDigest` | The exact source catalogue a selection was taken from; present only on a `catalogue-selection` revision. Not authored in the production cohort. |
| `revisionInputs.generatorContractVersion` | The generator contract that produced this shape. |
| `providers` | A Provider is the stable company or product identity. |
| `providers[].providerId` | Stable authority; every other record points here by this ID. |
| `providers[].displayName` | Presentation only; never matched on. |
| `providerApis` | A ProviderAPI is one callable API, protocol and origin boundary owned by a Provider. |
| `providerApis[].providerApiId` | Stable authority for this API boundary. |
| `providerApis[].providerId` | The Provider that owns the boundary. |
| `providerApis[].displayName` | Presentation only. |
| `providerApis[].origin` | Where requests to this boundary are sent. |
| `providerApis[].slots` | Optional reviewed endpoint slots. Without them, origin remains a literal and serialized bytes do not change. |
| `providerApis[].slots{}` | Slot named by a template placeholder, or by a required header. |
| `providerApis[].slots{}.kind` | `host-label`, `path-segment`, or `header`; host and path placeholders occupy a whole label or segment, except that a `host-label` placeholder may lead the first DNS label before a literal hyphenated suffix (`{location}-aiplatform`) and may repeat as whole path segments, rendered from one value. A rendered label over 63 octets is refused. The last two DNS labels stay fixed; this is not a registrable-domain or public-suffix check. |
| `providerApis[].slots{}.pattern` | Anchored Unicode regular expression checked on the value, in addition to injection-safe placement constraints. A `host-label` value is canonical lowercase: its ASCII letters fold before the pattern is checked, since hostnames are case-insensitive, and the folded value renders at every occurrence. `path-segment` and `header` values keep their case. |
| `providerApis[].slots{}.headerName` | Required only for a header slot: a lowercase non-authentication, non-framing header name. |
| `providerApis[].authProfiles` | Optional reviewed authorization definitions, selected by the adapter operation's auth profile ID. Absent definitions retain the installed static profile; no default is serialized. |
| `providerApis[].authProfiles{}` | One reviewed profile keyed by its exact ID. Runtime credential values never enter this definition. |
| `providerApis[].authProfiles{}.type` | `bearer`, `api-key`, `oauth2-jwt-bearer`, which exchanges a service-account key for a short-lived bearer token, or `aws-sigv4`, which signs each request with an AWS access key. |
| `providerApis[].authProfiles{}.header` | Reviewed authorization header name; bearer, `oauth2-jwt-bearer` and `snowflake-keypair-jwt` profiles use `authorization`. `aws-sigv4` has none: it sets `authorization`, `x-amz-date` and, with a session token, `x-amz-security-token`. |
| `providerApis[].authProfiles{}.credentialFormat` | `oauth2-jwt-bearer`: `service-account-json.v1`, a service-account key in JSON; `snowflake-keypair-jwt`: `pkcs8-pem.v1`, an unencrypted PKCS#8 PEM RSA key of 2048, 3072 or 4096 bits with public exponent 65537. |
| `providerApis[].authProfiles{}.tokenEndpoint` | `oauth2-jwt-bearer` only: the reviewed HTTPS token endpoint and the assertion's audience. The key's own `token_uri` is never used. |
| `providerApis[].authProfiles{}.scope` | `oauth2-jwt-bearer` only: the OAuth scope the assertion requests. |
| `providerApis[].authProfiles{}.assertionLifetimeSeconds` | `oauth2-jwt-bearer` only: the signed assertion's lifetime, 60 to 3600 seconds; also the longest an issued token is used. |
| `providerApis[].authProfiles{}.refreshSkewSeconds` | `oauth2-jwt-bearer` and `snowflake-keypair-jwt`: how long before the end of its lifetime a token stops being used; shorter than the assertion or token lifetime. |
| `providerApis[].authProfiles{}.exchangeTimeoutSeconds` | `oauth2-jwt-bearer` only: the deadline for one token exchange, 1 to 120 seconds. |
| `providerApis[].authProfiles{}.service` | `aws-sigv4` only: the AWS service's signing name, such as `bedrock-mantle`. The region is the endpoint host's second DNS label. |
| `providerApis[].authProfiles{}.accessKeyIdReference` | `aws-sigv4` only: the environment name of the access key id, read beside the credential reference, which holds the secret access key. Never `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` or `AWS_SESSION_TOKEN`, which belong to the host. |
| `providerApis[].authProfiles{}.bearerTokenReference` | `aws-sigv4` only, optional: the environment name of an Amazon Bedrock API key, never AWS's own `AWS_BEARER_TOKEN_BEDROCK`. When the key pair is not set, the key is sent as `Authorization: Bearer` with no signature; when both are set, the key pair signs. |
| `providerApis[].authProfiles{}.sessionTokenReference` | `aws-sigv4` only, optional: the environment name of a session token for temporary credentials; when it is unset, the request is signed without one. |
| `providerApis[].authProfiles{}.userReference` | `snowflake-keypair-jwt` only: the environment name of the Snowflake user the JWT is issued for, read beside the credential reference, which holds the unencrypted PKCS#8 private key. |
| `providerApis[].authProfiles{}.tokenLifetimeSeconds` | `snowflake-keypair-jwt` only: the signed JWT's lifetime, 60 to 3600 seconds; also the longest a signed JWT is reused. |
| `providerApis[].nativeBatchTransport` | The reviewed Batch driver and endpoint profile for this API. |
| `providerApis[].nativeBatchTransport.basePath` | The prefix for the driver’s Batch resource paths. |
| `providerApis[].nativeBatchTransport.driverId` | Selects the installed codec for submissions and job lifecycle requests. |
| `providerApis[].nativeBatchTransport.operations` | The exact native operations admitted by this Batch transport. |
| `providerApis[].nativeBatchTransport.operations[].nativeOperationId` | The native inference operation accepted for every item in the job. |
| `providerApis[].nativeBatchTransport.operations[].fileRequestPath` | The endpoint written into each uploaded JSONL row. |
| `providerApis[].nativeBatchTransport.originPolicy` | `root` uses the resolved authority’s root. `fireworks-management` also accepts its inference path. A regional policy requires the resolved realtime origin to match the reviewed ProviderAPI origin. |
| `providerApis[].nativeBatchTransport.originPolicy.regionalHostTemplate` | Regional Batch hostname with one `{region}` slot for lowercase ASCII letters, digits, and hyphens. The account supplies the matching HTTPS origin. |
| `providerApis[].nativeTransport` | Optional installed native path configuration; absent means the existing transport paths. |
| `providerApis[].nativeTransport.basePath` | Fixed path prefix appended once to the resolved origin, or an empty string. |
| `providerApis[].nativeTransport.requestPath` | Fixed buffered request path, optionally substituting catalogue-owned `{model}` segments. |
| `providerApis[].nativeTransport.streamPath` | Optional streaming path; absent means the buffered path. |
| `providerApis[].nativeTransport.messagesEnvelope` | Optional Messages body envelope for a host that addresses the model by path; only the Messages client installs it. |
| `providerApis[].nativeTransport.messagesEnvelope.model` | Always `path`: the model rides in the `{model}` path segments and is removed from the body. |
| `providerApis[].nativeTransport.messagesEnvelope.anthropicVersion` | Sent as the body's `anthropic_version` in place of the `anthropic-version` header. |
| `providerApis[].nativeTransport.messagesEnvelope.stream` | Optional `path`: the stream path alone chooses streaming and the body carries no `stream`; it needs a distinct stream path. |
| `providerApis[].nativeTransport.messagesEnvelope.betas` | Optional `body`: betas are sent as the body's `anthropic_beta` list, never an `anthropic-beta` header. |
| `providerApis[].nativeTransport.messagesEnvelope.streamFraming` | Optional `aws-event-stream`: each streamed Messages event arrives base64-encoded in an AWS event-stream `chunk`. |
| `providerApis[].nativeTransport.messagesEnvelope.refusedBetas` | Optional `anthropic-beta` values the host answers with a 400, each listed once. A request carrying one is unsupported on this host: a Group routes it to another member, and a request pinned here is refused before it is sent. |
| `providerApis[].nativeBatchSubmission` | Optional reviewed restriction on new Batch submissions through this ProviderAPI. It takes precedence over each model's endpoint evidence, including when a tenant overrides the wire model. |
| `providerApis[].nativeBatchSubmission.status` | `unsupported` when the provider has closed this API to new Batch submissions. |
| `providerApis[].nativeBatchSubmission.sourceUrls` | One or more distinct HTTPS links documenting the restriction on this ProviderAPI. |
| `providerApis[].adapterManifestRef` | Selects reviewed executable code by ID; portable data never selects an SDK or carries a credential. |
| `providerApis[].adapterManifestRef.adapterId` | The adapter that knows how to speak this API. |
| `providerApis[].adapterManifestRef.adapterVersion` | Pins the exact reviewed adapter contract. |
| `models` | A Model is semantic model identity, separate from any API or upstream spelling. |
| `models[].modelId` | Stable authority for the model; several Endpoints may share it. |
| `models[].displayName` | Presentation only. |
| `models[].maxOutputTokens` | Reviewed maximum output tokens the upstream model accepts; supplies the default when a caller states none. |
| `models[].contextWindowTokens` | Reviewed context window the upstream model accepts, as its vendor publishes it; discovery advertises it and execution never enforces it. |
| `models[].addedAt` | The UTC day (`YYYY-MM-DD`) the model was first added to the catalogue, which is the first day a public id served it; the dashboard marks recently added models with it. Absent on a catalogue model no Group serves yet, and on models built at run time, such as custom models. |
| `endpoints` | An Endpoint is Model × ProviderAPI: one model as one API actually serves it. |
| `endpoints[].endpointId` | Stable authority for that exact combination. |
| `endpoints[].providerApiId` | The API boundary this Endpoint is reached through. |
| `endpoints[].modelId` | The semantic model this Endpoint serves. |
| `endpoints[].upstreamModelId` | Catalogue-owned upstream spelling, used unless the account has a wire-model override; capability identity remains bound here. |
| `endpoints[].modelPathSegments` | Optional catalogue-owned segments substituted for `{model}` and escaped individually. These are not tenant slots; absent means the selected wire model as one segment. |
| `endpoints[].maxOutputTokens` | Optional output default and fallback admission ceiling overriding Model; Deployment wins, higher or lower. |
| `endpoints[].contextWindowTokens` | Optional context window overriding Model; Deployment wins, higher or lower. |
| `endpoints[].native` | Adapter-owned encoding facts for this Endpoint. |
| `endpoints[].native.adapterId` | Discriminates the installed adapter's native facts. |
| `endpoints[].native.messagesWire` | The reviewed Messages encoding values. |
| `endpoints[].native.messagesWire.midConversationSystem` | System turns inside Messages. |
| `endpoints[].native.messagesWire.thinkingBlock` | Manual thinking budget carrier. |
| `endpoints[].native.messagesWire.adaptiveThinking` | Adaptive thinking support. |
| `endpoints[].native.messagesWire.outputEffort` | Named output effort support. |
| `endpoints[].native.messagesWire.disabledThinking` | Disabled thinking support. |
| `endpoints[].native.messagesWire.omittedReasoning` | Thinking mode sent when the request names none; absent leaves the provider default. |
| `endpoints[].native.messagesWire.toolChoice` | Omitted means honoured. `ignored` means the provider accepts a required or named choice without honouring it. `refused` records an upstream rejection. `unsupported` means the reviewed contract does not admit required or named choices. All three reject forced choices before dispatch under either policy, because a text answer cannot stand in for the tool call. |
| `endpoints[].native.messagesWire.parallelToolUse` | `ignored` when the model takes disable_parallel_tool_use but does not honour it; absent means honoured. |
| `endpoints[].native.messagesWire.stopSequences` | `ignored` when the model takes stop_sequences but does not honour it; absent means honoured. |
| `endpoints[].native.messagesWire.thinkingBudget` | `ignored` when the host takes a manual thinking budget but does not keep to it; `absent` when there is no evidence either way. Omitted means honoured. |
| `endpoints[].native.messagesWire.reasoningEffort` | `ignored` when the model takes a named output effort but does not honour it; absent means honoured. |
| `endpoints[].native.messagesWire.thinkingBudgetField` | The request field by which the host bounds thinking, sent beside `budget_tokens`; omitted when the host reads `budget_tokens` itself. |
| `endpoints[].native.converseWire` | The reviewed Bedrock Converse wire facts that are model-gated on the one Converse request shape. |
| `endpoints[].native.converseWire.namedToolChoice` | `accepted` when the model takes `toolChoice: {tool: {name}}`; `absent` refuses a named tool choice. |
| `endpoints[].native.converseWire.toolResultStatus` | `accepted` when the model takes a tool result's `status`, so an error result can say so; `absent` refuses an error result. |
| `endpoints[].nativeBatch` | Optional evidence about the upstream asynchronous Batch API for this exact ProviderAPI and upstream model. |
| `endpoints[].nativeBatch.status` | `supported`, `unsupported`, or `unverified` when the reviewed sources leave support unresolved. |
| `endpoints[].nativeBatch.sourceUrls` | One or more distinct HTTPS links to the reviewed provider documentation. |
| `endpoints[].routes` | Every reviewed operation route available on this Endpoint. |
| `endpoints[].routes[].operationId` | The portable semantic operation a caller asks for. |
| `endpoints[].routes[].nativeOperationId` | The exact provider operation used to serve it. |
| `endpoints[].routes[].hostDefaultReasoningEffort` | Reviewed named reasoning effort used by this host when the request omits effort; absent means unknown. |
| `endpoints[].routes[].optionalSchemaProperties` | When a closed JSON schema leaves properties optional, this route enforces it with `strict: true` (`with-strict`) or with the flag omitted (`without-strict`). Omission of the fact means unverified. |
| `endpoints[].routes[].strictSchemaRefuses` | The keywords and string formats this route refuses in a strict schema, of those most hosts take. Omission of the fact means it refuses none of them. |
| `endpoints[].routes[].thinkingBudgetLevels` | On a route that takes named thinking levels but no token budget, the budget each level stands for, in strictly increasing order. With the route's reviewed approximation, best effort sends a requested budget as the nearest level; a tie goes to the lower level. |
| `endpoints[].routes[].thinkingBudgetLevels[].effort` | A named reasoning effort the route takes. |
| `endpoints[].routes[].thinkingBudgetLevels[].budgetTokens` | The thinking budget, in tokens, that the level stands for. |
| `endpoints[].routes[].stopSequencesRefused` | Present, always `true`, when the upstream answers an error to stop sequences on this route. A member whose route refuses them never receives them: the engine cuts the answer at them itself, whatever the fidelity policy. |
| `endpoints[].routes[].stopSequencesAnswerOnly` | Present, always `true`, when reviewed live evidence shows the reasoning upstream ends the answer at a stop sequence and never at one in its reasoning on this route. The engine sends stop sequences there; on any other Chat Completions or Messages route of a reasoning model it never sends them and cuts the answer itself. |
| `endpoints[].routes[].maxToolDefinitions` | Maximum number of tools the caller can declare in one request to this route. |
| `endpoints[].routes[].requiresExplicitToolChoice` | When true, a request declaring tools must require a tool, name one, or disable tool selection. Automatic selection is unavailable. |
| `endpoints[].routes[].behaviorBindings` | Exactly what this route supports; absence means unsupported, and capability booleans are never a second planning authority. |
| `endpoints[].routes[].behaviorBindings[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `endpoints[].routes[].behaviorBindings[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `endpoints[].routes[].behaviorBindings[].parameterBindings[].parameterDomainId` | The reviewed value domain this route accepts for that parameter. |
| `endpoints[].routes[].behaviorBindings[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `endpoints[].routes[].degradationIds` | The only adapter-owned degradation rules this route may ever consider; tenant policy must still approve one before best-effort can use it. |
| `endpoints[].variants` | The reviewed offerings of one Endpoint that differ only in reasoning posture, kept as data rather than as separate Models. |
| `endpoints[].variants[].displayName` | Presentation only. |
| `endpoints[].variants[].effort` | The reasoning effort the offering selects; absent means the provider default. |
| `endpoints[].variants[].reasoning` | Whether this offering reasons at all. |
| `endpoints[].variants[].variantId` | Stable authority for the variant within its Endpoint. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |

## The tenant configuration

Our authoring over that catalogue: which accounts we hold, which Endpoints
they may reach, what each Deployment exposes, and which public Groups we
offer.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `authoring.tenantConfiguration` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `authoring.tenantConfiguration`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the tenant configuration boundary so readers never have to guess its shape. |
| `revisionInputs` | The reviewed authority this snapshot was taken from. |
| `revisionInputs.authorityRevision` | The exact authority revision, so a snapshot can be traced back to its source. |
| `tenantId` | The tenant this authoring belongs to. |
| `providerTenants` | A ProviderTenant is one account with one Provider: who we are when we call them. |
| `providerTenants[].providerTenantId` | Stable authority for the account. |
| `providerTenants[].providerId` | The Provider the account is held with. |
| `providerTenants[].credentialResolverRef` | Names where the credential is fetched from at runtime; the value itself never enters a portable artifact. |
| `providerTenants[].credentialResolverRef.kind` | Whether the credential comes from the environment or from a named resolver. |
| `providerTenants[].credentialResolverRef.reference` | The environment variable name or resolver ID to look up. |
| `providerTenants[].slotResolverRefs` | Optional environment references for exactly the slots owned by this account's enabled APIs; never runtime values. Several accounts may use the same ProviderAPI. |
| `providerTenants[].slotResolverRefs{}` | Reference for one named slot. Shared slot names across enabled APIs must have identical definitions. |
| `providerTenants[].slotResolverRefs{}.kind` | `environment` only. No store value or authenticator is implied. |
| `providerTenants[].slotResolverRefs{}.reference` | Uppercase environment reference name, not a gateway-reserved or credential name. |
| `providerTenants[].modelOverrides` | Optional account-specific wire model spellings; keys must be canonical models of enabled Endpoints. |
| `providerTenants[].modelOverrides{}` | One wire spelling keyed by canonical model ID; it never changes the model's reviewed capabilities. |
| `providerTenants[].enabledEndpointIds` | The catalogue Endpoints this account is permitted to reach. |
| `fidelityPolicies` | Reusable admission postures that Deployments point at by ID. |
| `fidelityPolicies[].policyVersion` | Pins the policy shape. |
| `fidelityPolicies[].policyId` | Stable authority for the policy. |
| `fidelityPolicies[].mode` | Whether the policy can ever admit a degraded request at all. |
| `fidelityPolicies[].defaultMode` | Optional deployment policy metadata. A best-effort policy records `best_effort` when omitted. The public Group determines which modes it can serve. |
| `fidelityPolicies[].operationApprovals` | The reviewed approvals, one per operation and client dialect. |
| `fidelityPolicies[].operationApprovals[].approvedDegradationIds` | The exact adapter rules a caller may reach; anything else stays a rejection. |
| `fidelityPolicies[].operationApprovals[].operationId` | The semantic operation being approved for. |
| `fidelityPolicies[].operationApprovals[].clientDialectId` | The client dialect whose conventions this approval covers. |
| `fidelityPolicies[].operationApprovals[].reportCarrierId` | The carrier every disclosure under this approval must travel on. |
| `deployments` | A Deployment is one Endpoint served through one ProviderTenant: the unit that can actually be called. |
| `deployments[].deploymentId` | Stable authority for the callable unit. |
| `deployments[].endpointId` | The catalogue Endpoint being served. |
| `deployments[].providerTenantId` | The account it is served through, and therefore where its credential comes from. |
| `deployments[].operationIds` | The operations this Deployment is authored to serve. |
| `deployments[].fidelityPolicyId` | The admission posture this Deployment adopts. |
| `deployments[].continuationPolicies` | How a continued turn is reconstructed, per operation. |
| `deployments[].continuationPolicies[].continuationDomainId` | The conversation state space the continuation is expressed in. |
| `deployments[].continuationPolicies[].continuationPolicyId` | The reviewed reconstruction rule chosen from that space. |
| `deployments[].continuationPolicies[].operationId` | The operation the choice applies to. |
| `deployments[].behaviorSelections` | What this Deployment chooses to expose, per operation, from what the route supports. |
| `deployments[].behaviorSelections[].operationId` | The operation the selection applies to. |
| `deployments[].behaviorSelections[].bindings` | The behaviors selected for that operation; a selection can only narrow what the catalogue route offers. |
| `deployments[].behaviorSelections[].bindings[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `deployments[].behaviorSelections[].bindings[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `deployments[].behaviorSelections[].bindings[].parameterBindings[].parameterDomainId` | The reviewed value domain this Deployment selects for that parameter. |
| `deployments[].behaviorSelections[].bindings[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `deployments[].limits` | Per-deployment execution bounds. |
| `deployments[].limits.maxNativeAttempts` | How many upstream attempts one request may spend here. |
| `deployments[].limits.maxOutputTokens` | Optional output default and fallback admission ceiling overriding Endpoint then Model, higher or lower. |
| `deployments[].limits.contextWindowTokens` | Optional context window overriding Endpoint then Model, higher or lower. |
| `deployments[].enabled` | Whether the Deployment may serve traffic; a disabled one stays present for administration. |
| `deploymentGroups` | A Group is one public model on one client dialect, served by an ordered list of Deployments. |
| `deploymentGroups[].groupId` | Stable authority for the public offering. |
| `deploymentGroups[].clientDialectId` | The client dialect callers reach it on. |
| `deploymentGroups[].publicModelId` | The model name callers type; it is reviewed authoring, not a projection of an upstream ID. |
| `deploymentGroups[].addressable` | `false` keeps the Group off the public address map: only the fallback rules and ModelGroup members that name it reach it, `publicModelId` is only its display name, and it is never listed. One that nothing names fails to compile as unreachable. Absent means addressable. Not authored in the production cohort. |
| `deploymentGroups[].projectionContractRef` | The installed public projection this Group is served through. |
| `deploymentGroups[].projectionContractRef.projectionContractId` | Identifies that projection. |
| `deploymentGroups[].projectionContractRef.projectionContractVersion` | Pins its exact reviewed version. |
| `deploymentGroups[].enabled` | Whether the Group may serve traffic. |
| `deploymentGroups[].discovery` | How the Group appears to model-listing callers. |
| `deploymentGroups[].discovery.listed` | Whether the Group is advertised in model listings; unlisted Groups still serve direct requests. |
| `deploymentGroups[].deploymentIds` | The Deployments behind the Group, in the intended failover order. |
| `deploymentGroups[].operationId` | The single public operation this Group serves. |
| `deploymentGroups[].defaultReasoningEffort` | Optional default for callers who omit reasoning controls. By default, the Group sends it when a member's known host default differs. |
| `deploymentGroups[].alwaysSendDefaultReasoningEffort` | Set to `true` to send the Group's default on every member when the caller omits reasoning controls, even if the host default matches or is unknown. Requires `defaultReasoningEffort`. |
| `deploymentGroups[].defaultReasoningSummary` | Optional reasoning summary (`auto`, `concise` or `detailed`) for a Group that targets Responses, sent when the caller asks for none, and only to members whose reasoning-summary binding admits it. At least one member must admit it. |
| `deploymentGroups[].behaviorSelections` | What the Group exposes on its client dialect; it can only narrow the projection’s ceiling and its Deployments’ selections. |
| `deploymentGroups[].behaviorSelections[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `deploymentGroups[].behaviorSelections[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `deploymentGroups[].behaviorSelections[].parameterBindings[].parameterDomainId` | The reviewed value domain this Group selects for that parameter. |
| `deploymentGroups[].behaviorSelections[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `deploymentGroups[].routing` | How this Group retries and fails over. |
| `deploymentGroups[].routing.fallbackRules` | Where a request goes when a failure class exhausts this Group; empty means it is returned to the caller. |
| `deploymentGroups[].routing.fallbackRules[].failureClassId` | The failure class that triggers a move to another Group. Not authored in the production cohort. |
| `deploymentGroups[].routing.fallbackRules[].fallbackGroupIds` | The Groups that failure may move to, in order. Not authored in the production cohort. |
| `deploymentGroups[].routing.capabilityRoutes` | Where a request goes when it needs an input none of this Group's Deployments read: a Group without an address of its own that serves the same model on the same client dialect and projection, through a native API that reads it. Only an addressed Group whose callers carry their own history routes, and its target routes no further; absent means the Group refuses that input. In production, `aa/xai` on Chat Completions sends a request carrying a document to xAI's Responses API. |
| `deploymentGroups[].routing.capabilityRoutes[].capabilityId` | The input that routes: `input.file` or `input.image`. A UTF-8 text file on a Chat Completions Group is sent as text, so it never routes. |
| `deploymentGroups[].routing.capabilityRoutes[].groupId` | The Group that serves it. |
| `deploymentGroups[].routing.maxTotalNativeAttempts` | The Group-wide ceiling on upstream attempts for one request. |
| `deploymentGroups[].routing.maxRequestNativeAttempts` | A per-request attempt ceiling a caller may ask for; absent means the Group ceiling stands. Not authored in the production cohort. |
| `deploymentGroups[].routing.routingStrategyRef` | The sealed strategy being narrowed here. |
| `deploymentGroups[].routing.routingStrategyRef.routingStrategyId` | Identifies the sealed strategy. |
| `deploymentGroups[].routing.routingStrategyRef.routingStrategyVersion` | Pins its exact reviewed version. |
| `deploymentGroups[].routing.withinGroupRetryableFailureClasses` | Failures that may be retried before moving on. |
| `deploymentGroups[].targetOperationId` | The canonical operation to bridge to when it differs from the projection’s own semantic operation; it never changes the public wire tuple. |
| `modelGroups` | Public selections over models, each member backed by its own sealed DeploymentGroup per client dialect. Absent when none is authored. |
| `modelGroups[].modelGroupId` | Identifies the ModelGroup; never also a DeploymentGroup id. |
| `modelGroups[].candidateCoverage` | Operator routes can set `per-dialect` to select independently among enabled members on each client API. |
| `modelGroups[].publicModelId` | The model name callers type; it never also names an addressable DeploymentGroup on any dialect. |
| `modelGroups[].enabled` | A disabled ModelGroup stays compiled for administration but serves nothing. |
| `modelGroups[].discovery` | Whether discovery lists it. |
| `modelGroups[].discovery.listed` | Listed in `/v1/models`, with the capabilities every candidate shares. |
| `modelGroups[].maxRequestNativeAttempts` | The request-wide ceiling on upstream attempts across every candidate; at most the strategy ceiling. Per-dialect routes also cap execution at the selected dialect’s candidate capacity. Other routes validate the request ceiling against every dialect. |
| `modelGroups[].fallbackEligibleFailureClasses` | Failures that may move a request to the next candidate model before commitment; a subset of the strategy's. |
| `modelGroups[].advertisedContextWindowCeilingTokens` | A reviewed cap on the window discovery advertises, so clients that compact at a share of it (Codex) keep their compaction point. Absent means the members' smallest window. |
| `modelGroups[].providers` | Optional router-wide provider allowlist; absent allows all providers, while an empty list allows none. Intersects member, strategy, and trusted request limits. |
| `modelGroups[].models` | The member models, in the order the ordered strategy follows and every tie breaks by. |
| `modelGroups[].models[].modelId` | The member's canonical model; each referenced DeploymentGroup must serve exactly it. |
| `modelGroups[].models[].providers` | Optional member provider allowlist; absent adds no restriction, while an empty list permits no provider for this member. Never widens router or trusted request limits. |
| `modelGroups[].models[].deploymentGroups` | Its enabled DeploymentGroup on each dialect it serves. Without `per-dialect` coverage, every member serves the same client dialects. |
| `modelGroups[].models[].deploymentGroups[].clientDialectId` | The client dialect; the referenced group must be on it. |
| `modelGroups[].models[].deploymentGroups[].groupId` | The member's own sealed DeploymentGroup on that client dialect; never a ModelGroup. |
| `modelGroups[].models[].rankingVariantId` | The reviewed benchmarked variant a quality strategy ranks this member by. |
| `modelGroups[].strategyRef` | The sealed cross-model strategy being narrowed here. |
| `modelGroupStrategies` | Record<string, StrategyTree>; stores operator strategy definitions. |
| `modelGroupStrategies{}` | StrategyTree; defines one operator strategy. |
| `modelGroups[].strategyRef.operator` | string; names an operator strategy. |
| `modelGroups[].strategyRef.modelGroupStrategyId` | Identifies the sealed strategy. |
| `modelGroups[].strategyRef.modelGroupStrategyVersion` | Pins its exact reviewed version. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |

### Cross-model fallback: an ordered ModelGroup; an empty class list disables fallback

A ModelGroup is the cross-model fallback. Under `model-group.ordered.v1` a
request tries the members in authored order. A failure whose class is in
`fallbackEligibleFailureClasses` moves it to the next member, as long as no
public frame has left and `maxRequestNativeAttempts` is not spent. Any other
failure, a refusal, or a failure after the first frame goes back to the caller,
and a continuation stays on the member that served its first turn.

The annotated example carries one: `ordered-openai-then-anthropic`, addressed as
`openai-then-anthropic`, tries `fixture-openai-chat-none-tools` and then `fixture-anthropic-twin`,
and moves only on `rate-limited` or `provider-unavailable`, within two attempts.

- `fallbackEligibleFailureClasses: []` disables fallback but keeps the route:
  the ModelGroup serves its first admissible member and never moves on.
- `enabled: false` switches the whole ModelGroup off.
- A member's DeploymentGroup need not have an address of its own. With
  `addressable: false` only the ModelGroups and fallback rules that name it
  reach it.
- A cost or quality ModelGroup compiles only where reviewed model metadata is
  installed; without it, compilation refuses it by name.

## The compiled plan

The catalogue, the tenant authoring and the reviewed registries intersected
into everything one request needs. Nothing here is looked up again at
runtime.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `compiled` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `compiled`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the compiled plan boundary so readers never have to guess its shape. |
| `revisionInputs` | Every authority the compiler read, so a plan can be traced back to exactly what produced it. |
| `revisionInputs.reviewedSourceDigest` | The reviewed source snapshot behind the catalogue. |
| `revisionInputs.selectorDigest` | The selector that chose what the catalogue kept. |
| `revisionInputs.catalogueDigest` | The catalogue that was compiled. |
| `revisionInputs.tenantConfigurationDigest` | The tenant authoring that was compiled. |
| `revisionInputs.adapterRegistryDigest` | The adapter registry snapshot the ceilings came from. |
| `revisionInputs.behaviorContractRegistry` | The behavior registry snapshot the definitions came from. |
| `revisionInputs.behaviorContractRegistry.contentDigest` | The registry snapshot's contentDigest, so the inlined vocabulary can be matched to its source. |
| `revisionInputs.behaviorContractRegistry.revision` | The registry snapshot's revision, the digest of its own revisionInputs. |
| `revisionInputs.projectionContractRegistryDigest` | The projection registry snapshot the public contracts came from. |
| `revisionInputs.routingStrategyRegistryDigest` | The routing registry snapshot the strategies came from. |
| `revisionInputs.modelGroupStrategyRegistryDigest` | The ModelGroup strategy registry snapshot; present exactly when ModelGroups are. |
| `revisionInputs.compilerContractVersion` | The compiler contract that produced this plan. |
| `revisionInputs.schemaContractVersion` | The schema contract the plan is written against. |
| `tenantId` | The tenant this plan serves. |
| `behaviorContractDefinitions` | Every behavior definition the plan references, inlined so the runtime needs no registry lookup. |
| `behaviorContractDefinitions[].behaviorContractId` | Stable authority for the behavior. |
| `behaviorContractDefinitions[].capabilityId` | The capability the behavior contributes to. |
| `behaviorContractDefinitions[].semanticOperationId` | The operation the behavior is defined for. |
| `behaviorContractDefinitions[].phase` | The request lifecycle stage the behavior acts in. |
| `behaviorContractDefinitions[].area` | The part of the conversation the behavior touches. |
| `behaviorContractDefinitions[].parameterRequirements` | The parameters a binding must or may supply a domain for. |
| `behaviorContractDefinitions[].parameterRequirements[].parameterId` | The parameter being declared. |
| `behaviorContractDefinitions[].parameterRequirements[].required` | Whether a binding is invalid without a domain for it. |
| `behaviorContractDefinitions[].requiredBehaviorContractIds` | Behaviors that must also be bound for this one to mean anything. |
| `parameterDomainDefinitions` | Every parameter domain the plan references, inlined for the same reason. |
| `parameterDomainDefinitions[].parameterDomainId` | Stable authority for the domain. |
| `parameterDomainDefinitions[].parameterId` | The parameter the domain constrains. |
| `parameterDomainDefinitions[].domain` | The reviewed values that parameter accepts. |
| `parameterDomainDefinitions[].domain.kind` | Whether the domain is a closed list or a numeric range. |
| `parameterDomainDefinitions[].domain.values` | The accepted values of a closed list. |
| `parameterDomainDefinitions[].domain.maximum` | Highest accepted value of a range. |
| `parameterDomainDefinitions[].domain.minimum` | Lowest accepted value of a range. |
| `parameterDomainDefinitions[].domain.step` | The granularity accepted within the range. |
| `deployments` | Each Deployment resolved into everything one upstream call needs, with nothing left to look up. |
| `deployments[].deploymentId` | Stable authority for the callable unit. |
| `deployments[].providerId` | The Provider being called. |
| `deployments[].providerApiId` | The API boundary being called. |
| `deployments[].providerApiOrigin` | Where the call is sent, resolved from the catalogue. |
| `deployments[].slots` | Optional catalogue-owned endpoint slot definitions; the origin retains the template, never a resolved account value. |
| `deployments[].slots{}` | One named slot copied from this deployment's ProviderAPI. |
| `deployments[].slots{}.kind` | `host-label`, `path-segment`, or `header`. |
| `deployments[].slots{}.pattern` | Anchored pattern, checked before any credential read or transport; on a `host-label` slot, against the value with its ASCII letters folded to lowercase. |
| `deployments[].slots{}.headerName` | Header destination for a header slot only. |
| `deployments[].slotResolverRefs` | Optional account-owned references projected for exactly this ProviderAPI's slots. |
| `deployments[].slotResolverRefs{}` | Runtime reference for one required slot, with no value in portable authority. |
| `deployments[].slotResolverRefs{}.kind` | `environment` only. |
| `deployments[].slotResolverRefs{}.reference` | The environment name the trusted composition may read. Missing or unsafe values make the account unavailable without reading a credential. |
| `deployments[].nativeBatchTransport` | The reviewed Batch driver and endpoint profile for this API. |
| `deployments[].nativeBatchTransport.basePath` | The prefix for the driver’s Batch resource paths. |
| `deployments[].nativeBatchTransport.driverId` | Selects the installed codec for submissions and job lifecycle requests. |
| `deployments[].nativeBatchTransport.operations` | The exact native operations admitted by this Batch transport. |
| `deployments[].nativeBatchTransport.operations[].nativeOperationId` | The native inference operation accepted for every item in the job. |
| `deployments[].nativeBatchTransport.operations[].fileRequestPath` | The endpoint written into each uploaded JSONL row. |
| `deployments[].nativeBatchTransport.originPolicy` | `root` uses the resolved authority’s root. `fireworks-management` also accepts its inference path. A regional policy requires the resolved realtime origin to match the reviewed ProviderAPI origin. |
| `deployments[].nativeBatchTransport.originPolicy.regionalHostTemplate` | Regional Batch hostname with one `{region}` slot for lowercase ASCII letters, digits, and hyphens. The account supplies the matching HTTPS origin. |
| `deployments[].nativeTransport` | Optional reviewed native paths copied from the ProviderAPI, pinned to installed configuration. |
| `deployments[].nativeTransport.basePath` | Fixed native prefix joined once to the resolved origin. |
| `deployments[].nativeTransport.requestPath` | Reviewed buffered path with optional catalogue-owned `{model}` substitution. |
| `deployments[].nativeTransport.streamPath` | Optional reviewed streaming path; absent means the buffered path. |
| `deployments[].nativeTransport.messagesEnvelope` | Optional reviewed Messages body envelope copied from the ProviderAPI. |
| `deployments[].nativeTransport.messagesEnvelope.model` | Always `path`: the model is carried by the path alone. |
| `deployments[].nativeTransport.messagesEnvelope.anthropicVersion` | The reviewed body `anthropic_version`; no `anthropic-version` header is sent. |
| `deployments[].nativeTransport.messagesEnvelope.stream` | Optional `path`: the stream path alone chooses streaming and the body carries no `stream`; it needs a distinct stream path. |
| `deployments[].nativeTransport.messagesEnvelope.betas` | Optional `body`: betas are sent as the body's `anthropic_beta` list, never an `anthropic-beta` header. |
| `deployments[].nativeTransport.messagesEnvelope.streamFraming` | Optional `aws-event-stream`: each streamed Messages event arrives base64-encoded in an AWS event-stream `chunk`. |
| `deployments[].nativeTransport.messagesEnvelope.refusedBetas` | Optional `anthropic-beta` values the host answers with a 400, each listed once. A request carrying one is unsupported on this host: a Group routes it to another member, and a request pinned here is refused before it is sent. |
| `deployments[].adapterManifestRef` | The reviewed adapter that speaks this API. |
| `deployments[].adapterManifestRef.adapterId` | Identifies the adapter. |
| `deployments[].adapterManifestRef.adapterVersion` | Pins its exact reviewed contract. |
| `deployments[].trustedImplementationId` | The reviewed executable the adapter resolves to. |
| `deployments[].modelId` | The semantic model being served. |
| `deployments[].endpointId` | The catalogue Endpoint this was compiled from. |
| `deployments[].upstreamModelId` | Catalogue upstream identity and default wire spelling; account overrides do not change capability authority. |
| `deployments[].wireModelId` | Optional account wire-model override; absent uses upstreamModelId without adding a serialized default. A changed override gets independent destination health. |
| `deployments[].modelPathSegments` | Optional catalogue-owned native model segments; escaped individually and never resolved from tenant environment values. |
| `deployments[].providerTenantId` | The account the call is made under. |
| `deployments[].credentialResolverRef` | Where the credential is fetched at runtime; credentials stay on the Deployment and never on a Group. |
| `deployments[].credentialResolverRef.kind` | Whether it comes from the environment or a named resolver. |
| `deployments[].credentialResolverRef.reference` | The environment variable name or resolver ID to look up. |
| `deployments[].limits` | Per-deployment execution bounds. |
| `deployments[].limits.maxNativeAttempts` | How many upstream attempts one request may spend here. |
| `deployments[].limits.maxOutputTokens` | Resolved output default and fallback admission ceiling: Deployment, else Endpoint, else Model. |
| `deployments[].limits.contextWindowTokens` | Resolved context window: Deployment, else Endpoint, else Model. |
| `deployments[].native` | The Endpoint native block, copied unchanged. |
| `deployments[].native.adapterId` | The installed adapter this block describes. |
| `deployments[].native.messagesWire` | The Endpoint Messages encoding values; absent capabilities still require reviewed degradation approval. |
| `deployments[].native.messagesWire.midConversationSystem` | As `endpoints[].native.messagesWire.midConversationSystem`. |
| `deployments[].native.messagesWire.thinkingBlock` | As `endpoints[].native.messagesWire.thinkingBlock`. |
| `deployments[].native.messagesWire.adaptiveThinking` | As `endpoints[].native.messagesWire.adaptiveThinking`. |
| `deployments[].native.messagesWire.outputEffort` | As `endpoints[].native.messagesWire.outputEffort`. |
| `deployments[].native.messagesWire.disabledThinking` | As `endpoints[].native.messagesWire.disabledThinking`. |
| `deployments[].native.messagesWire.omittedReasoning` | As `endpoints[].native.messagesWire.omittedReasoning`. |
| `deployments[].native.messagesWire.toolChoice` | As `endpoints[].native.messagesWire.toolChoice`. |
| `deployments[].native.messagesWire.parallelToolUse` | As `endpoints[].native.messagesWire.parallelToolUse`. |
| `deployments[].native.messagesWire.stopSequences` | As `endpoints[].native.messagesWire.stopSequences`. |
| `deployments[].native.messagesWire.thinkingBudget` | As `endpoints[].native.messagesWire.thinkingBudget`. |
| `deployments[].native.messagesWire.reasoningEffort` | As `endpoints[].native.messagesWire.reasoningEffort`. |
| `deployments[].native.messagesWire.thinkingBudgetField` | As `endpoints[].native.messagesWire.thinkingBudgetField`. |
| `deployments[].native.converseWire` | The Endpoint's reviewed Converse wire facts, copied unchanged. |
| `deployments[].native.converseWire.namedToolChoice` | Whether the model takes a named tool choice. |
| `deployments[].native.converseWire.toolResultStatus` | Whether the model takes a tool result's error status. |
| `deployments[].nativeBatch` | The ProviderAPI's submission restriction when present. Otherwise this carries the Endpoint's reviewed Batch evidence when the deployment uses the same upstream model. |
| `deployments[].nativeBatch.status` | As `endpoints[].nativeBatch.status`. |
| `deployments[].nativeBatch.sourceUrls` | As `endpoints[].nativeBatch.sourceUrls`. |
| `deployments[].enabled` | Whether the Deployment may serve traffic. |
| `deployments[].operations` | One fully resolved contract per operation this Deployment serves. |
| `deployments[].operations[].operationId` | The semantic operation being served. |
| `deployments[].operations[].hostDefaultReasoningEffort` | The exact route's reviewed omitted-effort default, carried from Endpoint authority without inference. |
| `deployments[].operations[].optionalSchemaProperties` | When a closed JSON schema leaves properties optional, this route enforces it with `strict: true` (`with-strict`) or with the flag omitted (`without-strict`). Omission of the fact means unverified. |
| `deployments[].operations[].strictSchemaRefuses` | The keywords and string formats this route refuses in a strict schema, of those most hosts take. Omission of the fact means it refuses none of them. |
| `deployments[].operations[].thinkingBudgetLevels` | The exact route's budget for each named thinking level, carried from Endpoint authority; the engine reads it only with the operation's own reviewed budget-as-level approximation. |
| `deployments[].operations[].thinkingBudgetLevels[].effort` | A named reasoning effort the route takes. |
| `deployments[].operations[].thinkingBudgetLevels[].budgetTokens` | The thinking budget, in tokens, that the level stands for. |
| `deployments[].operations[].stopSequencesRefused` | Carried from Endpoint authority: the upstream refuses stop sequences on this route. The engine reads it whatever the fidelity policy and applies a request's stop sequences itself rather than forward them. |
| `deployments[].operations[].stopSequencesAnswerOnly` | Carried from Endpoint authority: the reasoning upstream ends only the answer at a stop sequence on this route, so the engine sends stop sequences rather than cut the answer itself. |
| `deployments[].operations[].maxToolDefinitions` | Maximum number of tools the caller can declare in one request to this route. |
| `deployments[].operations[].requiresExplicitToolChoice` | When true, a request declaring tools must require a tool, name one, or disable tool selection. Automatic selection is unavailable. |
| `deployments[].operations[].providerDialectId` | The provider wire protocol the call uses. |
| `deployments[].operations[].nativeOperationId` | The exact provider operation the call invokes. |
| `deployments[].operations[].authProfileId` | How the credential is presented on the wire. |
| `deployments[].operations[].authProfile` | Optional reviewed definition selected by authProfileId and pinned to installed configuration. Without it the installed static profile applies. |
| `deployments[].operations[].authProfile.type` | `bearer`, `api-key`, `oauth2-jwt-bearer` or `aws-sigv4`; authorization occurs only after the endpoint and final request boundary are validated. A host that does not install the kind reports the deployment not ready. |
| `deployments[].operations[].authProfile.header` | The exact reviewed header the authorizer supplies; runtime values are never serialized. |
| `deployments[].operations[].authProfile.credentialFormat` | `oauth2-jwt-bearer`: `service-account-json.v1`, a service-account key in JSON; `snowflake-keypair-jwt`: `pkcs8-pem.v1`, an unencrypted PKCS#8 PEM RSA key of 2048, 3072 or 4096 bits with public exponent 65537. |
| `deployments[].operations[].authProfile.tokenEndpoint` | `oauth2-jwt-bearer` only: the reviewed HTTPS token endpoint and the assertion's audience. The key's own `token_uri` is never used. |
| `deployments[].operations[].authProfile.scope` | `oauth2-jwt-bearer` only: the OAuth scope the assertion requests. |
| `deployments[].operations[].authProfile.assertionLifetimeSeconds` | `oauth2-jwt-bearer` only: the signed assertion's lifetime, 60 to 3600 seconds; also the longest an issued token is used. |
| `deployments[].operations[].authProfile.refreshSkewSeconds` | `oauth2-jwt-bearer` and `snowflake-keypair-jwt`: how long before the end of its lifetime a token stops being used; shorter than the assertion or token lifetime. |
| `deployments[].operations[].authProfile.exchangeTimeoutSeconds` | `oauth2-jwt-bearer` only: the deadline for one token exchange, 1 to 120 seconds. |
| `deployments[].operations[].authProfile.service` | `aws-sigv4` only: the AWS service's signing name, such as `bedrock-mantle`. The region is the endpoint host's second DNS label. |
| `deployments[].operations[].authProfile.accessKeyIdReference` | `aws-sigv4` only: the environment name of the access key id, read beside the credential reference, which holds the secret access key. Never `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` or `AWS_SESSION_TOKEN`, which belong to the host. |
| `deployments[].operations[].authProfile.bearerTokenReference` | `aws-sigv4` only, optional: the environment name of an Amazon Bedrock API key, never AWS's own `AWS_BEARER_TOKEN_BEDROCK`. When the key pair is not set, the key is sent as `Authorization: Bearer` with no signature; when both are set, the key pair signs. |
| `deployments[].operations[].authProfile.sessionTokenReference` | `aws-sigv4` only, optional: the environment name of a session token for temporary credentials; when it is unset, the request is signed without one. |
| `deployments[].operations[].authProfile.userReference` | `snowflake-keypair-jwt` only: the environment name of the Snowflake user the JWT is issued for, read beside the credential reference, which holds the unencrypted PKCS#8 private key. |
| `deployments[].operations[].authProfile.tokenLifetimeSeconds` | `snowflake-keypair-jwt` only: the signed JWT's lifetime, 60 to 3600 seconds; also the longest a signed JWT is reused. |
| `deployments[].operations[].requestContractId` | The reviewed encoder for the outbound request. |
| `deployments[].operations[].responseContractId` | The reviewed decoder for the response. |
| `deployments[].operations[].streamContractId` | The reviewed decoder for the streamed response. |
| `deployments[].operations[].replayContractId` | The reviewed rule for replaying prior assistant turns back to this provider. |
| `deployments[].operations[].replayRetentionMs` | How long replayable state stays valid upstream; a host may narrow this but never extend it. |
| `deployments[].operations[].errorContractId` | The reviewed mapping from provider errors to ours. |
| `deployments[].operations[].continuationDomainId` | The conversation state space continuations are expressed in. |
| `deployments[].operations[].continuationPolicyId` | The reviewed rule that reconstructs that state on a continued turn. |
| `deployments[].operations[].effectiveBehaviorBindings` | What this Deployment actually supports here, after the catalogue route, the adapter ceiling and tenant selection have been intersected. |
| `deployments[].operations[].effectiveBehaviorBindings[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `deployments[].operations[].effectiveBehaviorBindings[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `deployments[].operations[].effectiveBehaviorBindings[].parameterBindings[].parameterDomainId` | The reviewed value domain that survived intersection for that parameter. |
| `deployments[].operations[].effectiveBehaviorBindings[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `deployments[].operations[].fidelityAdmission` | The fidelity policy this Deployment enforces at admission. |
| `deployments[].operations[].fidelityAdmission.defaultMode` | The compiled tenant policy default. A strict-only policy records `strict`. A best-effort policy records its declared default or `best_effort`. |
| `deployments[].operations[].fidelityAdmission.requestModes` | The postures a caller may ask for here; strict is always among them. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions` | The admitted losses, reachable only in best-effort; empty means every unsupported field is a rejection. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].degradationId` | The adapter-owned rule this decision instantiates. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].operationId` | The semantic operation the decision applies to. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].defaultEligible` | Optional literal `false` retained in the sealed declaration. It does not distinguish omitted fidelity from explicit `best_effort`. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].clientDialectId` | The client dialect whose convention is being answered. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].reportCarrierId` | The carrier the disclosure is written to. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].when` | The request condition that triggers the decision. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].when.canonicalPath` | The canonical request field the convention arrives on. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].when.semanticFeatureId` | The closed client-dialect convention the decision answers for. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].action` | What happens to the field: dropped, replaced by the provider default, or carried forward in a changed shape. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].semanticClass` | Whether the loss changes advice to the provider or changes how the request operates. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].resultContract` | How the loss is disclosed to the caller. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].resultContract.kind` | Commits the decision to reporting the loss rather than applying it silently. |
| `deployments[].operations[].fidelityAdmission.degradationDecisions[].resultContract.reportCode` | The stable code the caller reads back on the carrier. |
| `deployments[].operations[].reviewedDegradationApprovalRefs` | Ordered three-string tuples `[degradationId, clientDialectId, reportCarrierId]`; hydration still validates the complete contextual rule. |
| `deployments[].operations[].reviewedDegradationApprovals` | `CompiledDegradationDecisionSchema[]` |
| `deployments[].operations[].reviewedDegradationApprovals[].degradationId` | `CompiledDegradationDecisionSchema.degradationId` |
| `deployments[].operations[].reviewedDegradationApprovals[].operationId` | `CompiledDegradationDecisionSchema.operationId` |
| `deployments[].operations[].reviewedDegradationApprovals[].defaultEligible` | Optional literal `false` retained in the sealed declaration. It does not distinguish omitted fidelity from explicit `best_effort`. |
| `deployments[].operations[].reviewedDegradationApprovals[].clientDialectId` | `CompiledDegradationDecisionSchema.clientDialectId` |
| `deployments[].operations[].reviewedDegradationApprovals[].reportCarrierId` | `CompiledDegradationDecisionSchema.reportCarrierId` |
| `deployments[].operations[].reviewedDegradationApprovals[].when` | `CompiledDegradationDecisionSchema.when` |
| `deployments[].operations[].reviewedDegradationApprovals[].when.canonicalPath` | `CompiledDegradationDecisionSchema.when.canonicalPath` |
| `deployments[].operations[].reviewedDegradationApprovals[].when.semanticFeatureId` | `CompiledDegradationDecisionSchema.when.semanticFeatureId` |
| `deployments[].operations[].reviewedDegradationApprovals[].action` | `CompiledDegradationDecisionSchema.action` |
| `deployments[].operations[].reviewedDegradationApprovals[].semanticClass` | `CompiledDegradationDecisionSchema.semanticClass` |
| `deployments[].operations[].reviewedDegradationApprovals[].resultContract` | `CompiledDegradationDecisionSchema.resultContract` |
| `deployments[].operations[].reviewedDegradationApprovals[].resultContract.kind` | `CompiledDegradationDecisionSchema.resultContract.kind` |
| `deployments[].operations[].reviewedDegradationApprovals[].resultContract.reportCode` | `CompiledDegradationDecisionSchema.resultContract.reportCode` |
| `deployments[].variants` | The reviewed reasoning offerings carried through from the Endpoint. |
| `deployments[].variants[].displayName` | Presentation only. |
| `deployments[].variants[].effort` | The reasoning effort it selects; absent means the provider default. |
| `deployments[].variants[].reasoning` | Whether this offering reasons at all. |
| `deployments[].variants[].variantId` | Stable authority for the variant. |
| `deploymentGroups` | Each public offering resolved into the complete plan for serving one request on one dialect. |
| `deploymentGroups[].groupId` | Stable authority for the public offering. |
| `deploymentGroups[].clientDialectId` | The client dialect callers reach it on. |
| `deploymentGroups[].publicModelId` | The model name callers type. |
| `deploymentGroups[].addressable` | `false` when the Group has no address: address resolution and discovery skip it, while fallback rules and ModelGroup candidates still reach it by id. Absent means addressable. |
| `deploymentGroups[].canonicalModelId` | The catalogue modelId every member Deployment serves; fallback Groups must share it. |
| `deploymentGroups[].enabled` | Whether the Group may serve traffic. |
| `deploymentGroups[].discovery` | How the Group appears to model-listing callers. |
| `deploymentGroups[].discovery.listed` | Whether it is advertised in model listings. |
| `deploymentGroups[].deploymentIds` | The Deployments behind it, in failover order. |
| `deploymentGroups[].capabilities` | What the Group can do, derived from its surviving behaviors; it is a summary for callers, never a planning authority. |
| `deploymentGroups[].totalNativeAttemptCeiling` | Equal to routing.maxTotalNativeAttempts, checked at compile time against member capacity and the sealed strategy's maximum. |
| `deploymentGroups[].projectionContractRef` | How the file stores `projectionContract`: a versioned reference into `registries.projectionContract`. |
| `deploymentGroups[].projectionContractRef.projectionContractId` | The referenced projection contract. |
| `deploymentGroups[].projectionContractRef.projectionContractVersion` | Its exact version. |
| `deploymentGroups[].projectionContract` | The installed public projection this Group is served through, inlined whole. |
| `deploymentGroups[].projectionContract.projectionContractId` | Identifies the installed projection. |
| `deploymentGroups[].projectionContract.projectionContractVersion` | Pins the exact reviewed version of that projection. |
| `deploymentGroups[].projectionContract.clientDialectId` | The client dialect callers reach it on. |
| `deploymentGroups[].projectionContract.semanticOperationId` | The canonical operation this client dialect means by default. |
| `deploymentGroups[].projectionContract.nativeProtocolId` | The public codec’s own wire protocol; it is not the selected provider target. |
| `deploymentGroups[].projectionContract.nativeOperationId` | The public codec’s own wire operation; it is not the selected provider target. |
| `deploymentGroups[].projectionContract.requestContractId` | The reviewed request decoder this projection uses. |
| `deploymentGroups[].projectionContract.responseContractId` | The reviewed response encoder this projection uses. |
| `deploymentGroups[].projectionContract.streamContractId` | The reviewed streaming encoder this projection uses. |
| `deploymentGroups[].projectionContract.replayContractId` | The reviewed rule for replaying prior assistant turns back to the provider. |
| `deploymentGroups[].projectionContract.errorContractId` | The reviewed error shape this projection returns. |
| `deploymentGroups[].projectionContract.continuationDomainId` | The conversation state space continuations are expressed in. |
| `deploymentGroups[].projectionContract.continuationPolicyId` | How a continued turn reconstructs that state. |
| `deploymentGroups[].projectionContract.trustedImplementationId` | The reviewed executable projection; never reconstructed from a dialect or provider name. |
| `deploymentGroups[].projectionContract.trustedImplementationVersion` | Pins the exact reviewed build of that implementation. |
| `deploymentGroups[].projectionContract.requestInputOmissions` | Reviewed Chat history omissions, separate from provider request admission; actual unsigned reasoning echoes are omitted and disclosed before dispatch, including under strict. |
| `deploymentGroups[].projectionContract.responseOutputOmissions` | Reviewed output-only losses, separate from request admission; actual loss is disclosed even under strict. |
| `deploymentGroups[].projectionContract.responseOutputOmissions[].kind` | The approved loss. Encrypted reasoning, an Anthropic thinking signature or redacted thinking is left out while visible reasoning and its summary stay. `chat-block-order` moves blocks a buffered Chat message cannot place, under best effort only. |
| `deploymentGroups[].projectionContract.responseOutputOmissions[].providerDialectId` | The actual selected native wire to which this omission applies. |
| `deploymentGroups[].projectionContract.responseOutputOmissions[].reportCarrierId` | Complete fidelity report in headers when known before commitment, and terminal `x-tokedex-fidelity-v1` metadata for streams; never terminal buffering. |
| `deploymentGroups[].projectionContract.behaviorCeiling` | The widest behavior set any Group on this projection may expose; a Group can only narrow it. |
| `deploymentGroups[].projectionContract.behaviorCeiling[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `deploymentGroups[].projectionContract.behaviorCeiling[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `deploymentGroups[].projectionContract.behaviorCeiling[].parameterBindings[].parameterDomainId` | The widest reviewed value domain this projection permits for that parameter. |
| `deploymentGroups[].projectionContract.behaviorCeiling[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `deploymentGroups[].projectionContract.fidelityCeiling` | The widest request-side fidelity posture any Group on this projection may admit. |
| `deploymentGroups[].projectionContract.fidelityCeiling.allowedRequestModes` | The admission modes a caller may request here; strict is always among them. |
| `deploymentGroups[].projectionContract.fidelityCeiling.allowedDegradationIds` | The only request-side degradation rules this client dialect may admit. |
| `deploymentGroups[].projectionContract.fidelityCeiling.reportCarriers` | The reviewed request-side degradation report channels; output omissions declare their carrier separately. |
| `deploymentGroups[].routingStrategyRef` | How the file stores `routingStrategy`: a versioned reference into `registries.routingStrategy`. |
| `deploymentGroups[].routingStrategyRef.routingStrategyId` | The referenced routing strategy. |
| `deploymentGroups[].routingStrategyRef.routingStrategyVersion` | Its exact version. |
| `deploymentGroups[].routingStrategy` | The sealed retry and failover strategy this Group narrows; it can never widen it. |
| `deploymentGroups[].routingStrategy.fallbackEligibleFailureClasses` | Failures that may move the request to another deployment. |
| `deploymentGroups[].routingStrategy.maximumNativeAttempts` | The hard ceiling on upstream attempts one request may make. |
| `deploymentGroups[].routingStrategy.routingStrategyId` | Identifies the sealed strategy. |
| `deploymentGroups[].routingStrategy.routingStrategyVersion` | Pins the exact reviewed version of that strategy. |
| `deploymentGroups[].routingStrategy.withinGroupRetryableFailureClasses` | Failures that may be retried against the same deployment. |
| `deploymentGroups[].routingStrategy.followUpRetry` | How a follow-up turn retries the deployment it is on before it moves on, to keep the provider's prompt cache; absent when the strategy never retries in place. |
| `deploymentGroups[].routingStrategy.followUpRetry.attemptsPerDeployment` | The most native calls one visit to a deployment makes on a follow-up turn (2 to 8). |
| `deploymentGroups[].routingStrategy.followUpRetry.backoffMs` | The wait before each retry, in milliseconds: one fewer entry than attemptsPerDeployment. |
| `deploymentGroups[].routingStrategy.followUpRetry.maxRetryAfterMs` | The longest provider Retry-After a retry waits for; a longer one moves to the next deployment. |
| `deploymentGroups[].routing` | This Group’s narrowing of the sealed strategy. |
| `deploymentGroups[].routing.maxTotalNativeAttempts` | The Group's ceiling on upstream attempts; must not exceed the strategy's maximumNativeAttempts. |
| `deploymentGroups[].routing.maxRequestNativeAttempts` | A per-request attempt ceiling a caller may ask for; absent means the Group ceiling stands. Not authored in the production cohort. |
| `deploymentGroups[].routing.withinGroupRetryableFailureClasses` | Failures that may be retried before moving on. |
| `deploymentGroups[].routing.fallbackRules` | Where a request goes when a failure class exhausts this Group; empty means it is returned to the caller. |
| `deploymentGroups[].routing.fallbackRules[].failureClassId` | The failure class that triggers a move to another Group. Not authored in the production cohort. |
| `deploymentGroups[].routing.fallbackRules[].fallbackGroupIds` | The Groups that failure may move to, in order. Not authored in the production cohort. |
| `deploymentGroups[].routing.capabilityRoutes` | Where a request goes when it needs an input none of this Group's Deployments read: a Group without an address of its own that serves the same model on the same client dialect and projection, through a native API that reads it. Only an addressed Group whose callers carry their own history routes, and its target routes no further; absent means the Group refuses that input. In production, `aa/xai` on Chat Completions sends a request carrying a document to xAI's Responses API. |
| `deploymentGroups[].routing.capabilityRoutes[].capabilityId` | The input that routes: `input.file` or `input.image`. A UTF-8 text file on a Chat Completions Group is sent as text, so it never routes. |
| `deploymentGroups[].routing.capabilityRoutes[].groupId` | The Group that serves it. |
| `deploymentGroups[].defaultReasoningEffort` | The authored Group default, checked against the public and selected member's effort domains before synthesis and dispatch. |
| `deploymentGroups[].alwaysSendDefaultReasoningEffort` | Whether every member must receive the Group's explicit default when the caller omits reasoning controls. |
| `deploymentGroups[].defaultReasoningSummary` | The authored summary default, applied after member admission to each member whose reasoning-summary binding admits the value. |
| `deploymentGroups[].continuationPolicyId` | The reviewed rule that reconstructs conversation state on a continued turn, for every slice. |
| `deploymentGroups[].operations` | One wire slice for each provider API the members use, ordered by the first member on each. A slice serves the members on its `providerDialectId`. |
| `deploymentGroups[].operations[].operationId` | The canonical operation actually executed, which may differ from the client dialect’s default. |
| `deploymentGroups[].operations[].providerDialectId` | The provider wire protocol the call is made in. |
| `deploymentGroups[].operations[].nativeOperationId` | The exact provider operation invoked. |
| `deploymentGroups[].operations[].requestContractId` | The reviewed encoder for the outbound request. |
| `deploymentGroups[].operations[].responseContractId` | The reviewed decoder for the response. |
| `deploymentGroups[].operations[].streamContractId` | The reviewed decoder for the streamed response. |
| `deploymentGroups[].operations[].replayContractId` | The reviewed rule for replaying prior assistant turns back to the provider. |
| `deploymentGroups[].operations[].replayRetentionMs` | How long replayable state stays valid upstream on this route. |
| `deploymentGroups[].operations[].errorContractId` | The reviewed mapping from provider errors to ours. |
| `deploymentGroups[].operations[].continuationDomainId` | The conversation state space continuations are expressed in. |
| `deploymentGroups[].operations[].effectiveBehaviorBindings` | What this client dialect actually supports, after the Deployment, the projection ceiling and Group selection have been intersected; a domain here is narrowed to the exact model served. |
| `deploymentGroups[].operations[].effectiveBehaviorBindings[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `deploymentGroups[].operations[].effectiveBehaviorBindings[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `deploymentGroups[].operations[].effectiveBehaviorBindings[].parameterBindings[].parameterDomainId` | The reviewed value domain that survived intersection for that parameter. |
| `deploymentGroups[].operations[].effectiveBehaviorBindings[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `deploymentGroups[].operations[].fidelityAdmission` | The fidelity policy this Group enforces at admission. |
| `deploymentGroups[].operations[].fidelityAdmission.defaultMode` | Omitting the policy is equivalent to asking for `best_effort`. Exact-only Groups apply `strict` to either request. |
| `deploymentGroups[].operations[].fidelityAdmission.requestModes` | The postures a caller may ask for here; strict is always among them. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions` | The admitted losses, reachable only in best-effort; empty means every unsupported field is a rejection. |
| `deploymentGroups[].projectionContract.targetOperationIds` | The closed extra canonical targets a Group on this projection may name; omission permits only the semantic operation. |
| `deploymentGroups[].projectionContract.fidelityCeiling.reportCarriers[].contractVersion` | Pins the disclosure format the carrier speaks. |
| `deploymentGroups[].projectionContract.fidelityCeiling.reportCarriers[].clientDialectId` | The client dialect this carrier belongs to. |
| `deploymentGroups[].projectionContract.fidelityCeiling.reportCarriers[].reportCarrierId` | The exact carrier the report is written to. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].degradationId` | The adapter-owned rule this decision instantiates. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].operationId` | The semantic operation the decision applies to. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].defaultEligible` | Optional literal `false` retained in the sealed declaration. It does not distinguish omitted fidelity from explicit `best_effort`. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].clientDialectId` | The client dialect whose convention is being answered. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].reportCarrierId` | The carrier the disclosure is written to. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].when` | The request condition that triggers the decision. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].when.canonicalPath` | The canonical request field the convention arrives on. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].when.semanticFeatureId` | The closed client-dialect convention the decision answers for. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].action` | What happens to the field: dropped, replaced by the provider default, or carried forward in a changed shape. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].semanticClass` | Whether the loss changes advice to the provider or changes how the request operates. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].resultContract` | How the loss is disclosed to the caller. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].resultContract.kind` | Commits the decision to reporting the loss rather than applying it silently. |
| `deploymentGroups[].operations[].fidelityAdmission.degradationDecisions[].resultContract.reportCode` | The stable code the caller reads back on the carrier. |
| `deploymentGroups[].operations[].reviewedDegradationApprovalRefs` | Ordered three-string tuples `[degradationId, clientDialectId, reportCarrierId]`; static-member and projection permissions remain independent checks. |
| `deploymentGroups[].operations[].reviewedDegradationApprovals` | `CompiledDegradationDecisionSchema[]` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].degradationId` | `CompiledDegradationDecisionSchema.degradationId` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].operationId` | `CompiledDegradationDecisionSchema.operationId` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].defaultEligible` | Optional literal `false` retained in the sealed declaration. It does not distinguish omitted fidelity from explicit `best_effort`. |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].clientDialectId` | `CompiledDegradationDecisionSchema.clientDialectId` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].reportCarrierId` | `CompiledDegradationDecisionSchema.reportCarrierId` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].when` | `CompiledDegradationDecisionSchema.when` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].when.canonicalPath` | `CompiledDegradationDecisionSchema.when.canonicalPath` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].when.semanticFeatureId` | `CompiledDegradationDecisionSchema.when.semanticFeatureId` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].action` | `CompiledDegradationDecisionSchema.action` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].semanticClass` | `CompiledDegradationDecisionSchema.semanticClass` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].resultContract` | `CompiledDegradationDecisionSchema.resultContract` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].resultContract.kind` | `CompiledDegradationDecisionSchema.resultContract.kind` |
| `deploymentGroups[].operations[].reviewedDegradationApprovals[].resultContract.reportCode` | `CompiledDegradationDecisionSchema.resultContract.reportCode` |
| `projectionContracts` | Every installed public projection the plan references, inlined. |
| `projectionContracts[].projectionContractId` | Identifies the installed projection. |
| `projectionContracts[].projectionContractVersion` | Pins the exact reviewed version of that projection. |
| `projectionContracts[].clientDialectId` | The client dialect callers reach it on. |
| `projectionContracts[].semanticOperationId` | The canonical operation this client dialect means by default. |
| `projectionContracts[].targetOperationIds` | The closed extra canonical targets a Group on this projection may name; omission permits only the semantic operation. |
| `projectionContracts[].nativeProtocolId` | The public codec’s own wire protocol; it is not the selected provider target. |
| `projectionContracts[].nativeOperationId` | The public codec’s own wire operation; it is not the selected provider target. |
| `projectionContracts[].requestContractId` | The reviewed request decoder this projection uses. |
| `projectionContracts[].responseContractId` | The reviewed response encoder this projection uses. |
| `projectionContracts[].streamContractId` | The reviewed streaming encoder this projection uses. |
| `projectionContracts[].replayContractId` | The reviewed rule for replaying prior assistant turns back to the provider. |
| `projectionContracts[].errorContractId` | The reviewed error shape this projection returns. |
| `projectionContracts[].continuationDomainId` | The conversation state space continuations are expressed in. |
| `projectionContracts[].continuationPolicyId` | How a continued turn reconstructs that state. |
| `projectionContracts[].trustedImplementationId` | The reviewed executable projection; never reconstructed from a dialect or provider name. |
| `projectionContracts[].trustedImplementationVersion` | Pins the exact reviewed build of that implementation. |
| `projectionContracts[].requestInputOmissions` | Reviewed Chat history omissions, separate from provider request admission; actual unsigned reasoning echoes are omitted and disclosed before dispatch, including under strict. |
| `projectionContracts[].responseOutputOmissions` | Reviewed output-only losses, separate from request admission; actual loss is disclosed even under strict. |
| `projectionContracts[].responseOutputOmissions[].kind` | The approved loss. Encrypted reasoning, an Anthropic thinking signature or redacted thinking is left out while visible reasoning and its summary stay. `chat-block-order` moves blocks a buffered Chat message cannot place, under best effort only. |
| `projectionContracts[].responseOutputOmissions[].providerDialectId` | The actual selected native wire to which this omission applies. |
| `projectionContracts[].responseOutputOmissions[].reportCarrierId` | Complete fidelity report in headers when known before commitment, and terminal `x-tokedex-fidelity-v1` metadata for streams; never terminal buffering. |
| `projectionContracts[].behaviorCeiling` | The widest behavior set any Group on this projection may expose; a Group can only narrow it. |
| `projectionContracts[].behaviorCeiling[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `projectionContracts[].behaviorCeiling[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `projectionContracts[].behaviorCeiling[].parameterBindings[].parameterDomainId` | The widest reviewed value domain this projection permits for that parameter. |
| `projectionContracts[].behaviorCeiling[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `projectionContracts[].fidelityCeiling` | The widest request-side fidelity posture any Group on this projection may admit. |
| `projectionContracts[].fidelityCeiling.allowedRequestModes` | The admission modes a caller may request here; strict is always among them. |
| `projectionContracts[].fidelityCeiling.allowedDegradationIds` | The only request-side degradation rules this client dialect may admit. |
| `projectionContracts[].fidelityCeiling.reportCarriers` | The reviewed request-side degradation report channels; output omissions declare their carrier separately. |
| `projectionContracts[].fidelityCeiling.reportCarriers[].contractVersion` | Pins the disclosure format the carrier speaks. |
| `projectionContracts[].fidelityCeiling.reportCarriers[].clientDialectId` | The client dialect this carrier belongs to. |
| `projectionContracts[].fidelityCeiling.reportCarriers[].reportCarrierId` | The exact carrier the report is written to. |
| `routingStrategies` | Every sealed routing strategy the plan references, inlined. |
| `routingStrategies[].routingStrategyId` | Identifies the sealed strategy. |
| `routingStrategies[].routingStrategyVersion` | Pins the exact reviewed version of that strategy. |
| `routingStrategies[].maximumNativeAttempts` | The hard ceiling on upstream attempts one request may make. |
| `routingStrategies[].withinGroupRetryableFailureClasses` | Failures that may be retried against the same deployment. |
| `routingStrategies[].fallbackEligibleFailureClasses` | Failures that may move the request to another deployment. |
| `routingStrategies[].followUpRetry` | How a follow-up turn retries the deployment it is on before it moves on, to keep the provider's prompt cache; absent when the strategy never retries in place. |
| `routingStrategies[].followUpRetry.attemptsPerDeployment` | The most native calls one visit to a deployment makes on a follow-up turn (2 to 8). |
| `routingStrategies[].followUpRetry.backoffMs` | The wait before each retry, in milliseconds: one fewer entry than attemptsPerDeployment. |
| `routingStrategies[].followUpRetry.maxRetryAfterMs` | The longest provider Retry-After a retry waits for; a longer one moves to the next deployment. |
| `modelGroups` | Public selections over models, each member backed by its own sealed DeploymentGroup per client dialect. Absent when none is authored. |
| `modelGroups[].modelGroupId` | Identifies the ModelGroup; never also a DeploymentGroup id. |
| `modelGroups[].candidateCoverage` | Operator routes can set `per-dialect` to select independently among enabled members on each client API. |
| `modelGroups[].publicModelId` | The model name callers type; it never also names an addressable DeploymentGroup on any dialect. |
| `modelGroups[].enabled` | A disabled ModelGroup stays compiled for administration but serves nothing. |
| `modelGroups[].discovery` | Whether discovery lists it. |
| `modelGroups[].discovery.listed` | Listed in `/v1/models`, with the capabilities every candidate shares. |
| `modelGroups[].maxRequestNativeAttempts` | The request-wide ceiling on upstream attempts across every candidate; at most the strategy ceiling. Per-dialect routes also cap execution at the selected dialect’s candidate capacity. Other routes validate the request ceiling against every dialect. |
| `modelGroups[].fallbackEligibleFailureClasses` | Failures that may move a request to the next candidate model before commitment; a subset of the strategy's. |
| `modelGroups[].advertisedContextWindowCeilingTokens` | A reviewed cap on the window discovery advertises, so clients that compact at a share of it (Codex) keep their compaction point. Absent means the members' smallest window. |
| `modelGroups[].providers` | Optional router-wide provider allowlist; absent allows all providers, while an empty list allows none. Intersects member, strategy, and trusted request limits. |
| `modelGroups[].models` | The member models, in the order the ordered strategy follows and every tie breaks by. |
| `modelGroups[].models[].modelId` | The member's canonical model; each referenced DeploymentGroup must serve exactly it. |
| `modelGroups[].models[].providers` | Optional member provider allowlist; absent adds no restriction, while an empty list permits no provider for this member. Never widens router or trusted request limits. |
| `modelGroups[].models[].deploymentGroups` | Its enabled DeploymentGroup on each dialect it serves. Without `per-dialect` coverage, every member serves the same client dialects. |
| `modelGroups[].models[].deploymentGroups[].clientDialectId` | The client dialect; the referenced group must be on it. |
| `modelGroups[].models[].deploymentGroups[].groupId` | The member's own sealed DeploymentGroup on that client dialect; never a ModelGroup. |
| `modelGroups[].models[].rankingVariantId` | The reviewed benchmarked variant a quality strategy ranks this member by. |
| `modelGroups[].strategySource` | "reviewed" or "operator"; selects the strategy trust path. |
| `modelGroups[].modelGroupStrategyRef` | How the file stores `modelGroupStrategy`: a versioned reference into `registries.modelGroupStrategy`. |
| `modelGroups[].modelGroupStrategyRef.modelGroupStrategyId` | The referenced ModelGroup strategy. |
| `modelGroups[].modelGroupStrategyRef.modelGroupStrategyVersion` | Its exact version. |
| `modelGroups[].modelGroupStrategyRef.strategyDigest` | String; offline tree digest carried by this compiled reference. |
| `modelGroups[].modelGroupStrategy` | The sealed strategy this ModelGroup narrows, inlined. |
| `modelGroups[].modelGroupStrategy.modelGroupStrategyId` | Identifies the sealed strategy. |
| `modelGroups[].modelGroupStrategy.modelGroupStrategyVersion` | Pins the exact reviewed version of that strategy. |
| `modelGroups[].modelGroupStrategy.strategyDigest` | String; canonical tree digest computed offline and bound by the compiled seal. |
| `modelGroups[].modelGroupStrategy.maximumNativeAttempts` | The hard ceiling on upstream attempts one request may make across all candidates. |
| `modelGroups[].modelGroupStrategy.fallbackEligibleFailureClasses` | Failures that may move a request to the next candidate model before commitment. |
| `modelGroups[].clientDialects` | One entry per client dialect, derived from the members and re-derived by validation. |
| `modelGroups[].clientDialects[].clientDialectId` | The client dialect. |
| `modelGroups[].clientDialects[].candidates` | Each member's DeploymentGroup on this client dialect, in member order. |
| `modelGroups[].clientDialects[].candidates[].modelId` | The member model. |
| `modelGroups[].clientDialects[].candidates[].groupId` | The sealed DeploymentGroup that admits and serves it. |
| `modelGroups[].clientDialects[].capabilities` | The capabilities every candidate shares, for discovery rows only; each candidate's own DeploymentGroup still admits every request. |
| `modelGroups[].clientDialects[].contextWindowTokens` | The smallest context window across every candidate deployment, capped by the advertised ceiling; absent unless all have one. |
| `modelGroups[].clientDialects[].totalNativeAttemptCeiling` | The sum of the candidates’ attempt ceilings. It caps the request budget on this client dialect. |
| `modelGroupStrategies` | Every sealed ModelGroup strategy the plan references, inlined. Present exactly when ModelGroups are. |
| `modelGroupStrategies[].modelGroupStrategyId` | Identifies the sealed strategy. |
| `modelGroupStrategies[].modelGroupStrategyVersion` | Pins the exact reviewed version of that strategy. |
| `modelGroupStrategies[].strategyDigest` | String; canonical tree digest computed offline and bound by the compiled seal. |
| `modelGroupStrategies[].maximumNativeAttempts` | The hard ceiling on upstream attempts one request may make across all candidates. |
| `modelGroupStrategies[].fallbackEligibleFailureClasses` | Failures that may move a request to the next candidate model before commitment. |
| `closure` | How the file stores the inlined registry entries: references, resolved in `registries` on read. The contentDigest covers the resolved plan. |
| `closure.behaviorContractIds` | `behaviorContractDefinitions`, by id, in order. |
| `closure.parameterDomainIds` | `parameterDomainDefinitions`, by id, in order. |
| `closure.projectionContracts` | `projectionContracts`, by versioned reference, in order. |
| `closure.projectionContracts[].projectionContractId` | The referenced projection contract. |
| `closure.projectionContracts[].projectionContractVersion` | Its exact version. |
| `closure.routingStrategies` | `routingStrategies`, by versioned reference, in order. |
| `closure.routingStrategies[].routingStrategyId` | The referenced routing strategy. |
| `closure.routingStrategies[].routingStrategyVersion` | Its exact version. |
| `closure.modelGroupStrategies` | `modelGroupStrategies`, by versioned reference, in order; absent without ModelGroups. |
| `closure.modelGroupStrategies[].modelGroupStrategyId` | The referenced ModelGroup strategy. |
| `closure.modelGroupStrategies[].modelGroupStrategyVersion` | Its exact version. |
| `closure.modelGroupStrategies[].strategyDigest` | String; canonical tree digest computed offline and bound by the compiled seal. |
| `closure.modelGroupStrategies[].maximumNativeAttempts` | The hard ceiling on upstream attempts one request may make across all candidates. |
| `closure.modelGroupStrategies[].fallbackEligibleFailureClasses` | Failures that may move a request to the next candidate model before commitment. |
| `closure.modelGroupStrategies[].facts` | object; binds the facts read by selection. |
| `closure.modelGroupStrategies[].facts.cost-per-task` | object; binds the cost per task fact. |
| `closure.modelGroupStrategies[].facts.cost-per-task.metric` | string; identifies the published index the cost per task is measured over. |
| `closure.modelGroupStrategies[].facts.intelligence` | object; binds the intelligence fact. |
| `closure.modelGroupStrategies[].facts.intelligence.metric` | string; identifies the published intelligence metric. |
| `closure.modelGroupStrategies[].facts.price` | object; binds the price fact. |
| `closure.modelGroupStrategies[].facts.price.priceBlend` | object; weights input and output token prices. |
| `closure.modelGroupStrategies[].facts.price.priceBlend.inputWeight` | integer; weights input token pricing. |
| `closure.modelGroupStrategies[].facts.price.priceBlend.outputWeight` | integer; weights output token pricing. |
| `closure.modelGroupStrategies[].facts.price.source` | "token-blend"; selects blended token pricing. |
| `closure.modelGroupStrategies[].facts.time-per-task` | object; binds the time per task fact. |
| `closure.modelGroupStrategies[].facts.time-per-task.metric` | string; identifies the published index the time per task is measured over. |
| `closure.modelGroupStrategies[].language` | "strategy-tree.v1"; identifies the selection language. |
| `closure.modelGroupStrategies[].strategy` | Strategy; selects and orders members. |
| `closure.modelGroupStrategies[].strategy.pipeline` | array; applies selection steps in order. |
| `closure.modelGroupStrategies[].strategy.pipeline[].filter` | predicate; excludes members failing its condition. |
| `closure.modelGroupStrategies[].strategy.pipeline[].sort` | array; orders surviving members by its keys. |
| `closure.modelGroupStrategies[].strategy.pipeline[].sort[].cost-per-task` | "asc" or "desc"; orders members by cost per task. |
| `closure.modelGroupStrategies[].strategy.pipeline[].sort[].intelligence` | "asc" or "desc"; orders members by intelligence. |
| `closure.modelGroupStrategies[].strategy.pipeline[].sort[].price` | "asc" or "desc"; orders members by blended token price. |
| `closure.modelGroupStrategies[].strategy.pipeline[].sort[].time-per-task` | "asc" or "desc"; orders members by time per task. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |
| `modelGroupStrategies[].facts` | object; binds the facts read by selection. |
| `modelGroupStrategies[].facts.cost-per-task` | object; binds the cost per task fact. |
| `modelGroupStrategies[].facts.cost-per-task.metric` | string; identifies the published index the cost per task is measured over. |
| `modelGroupStrategies[].facts.intelligence` | object; binds the intelligence fact. |
| `modelGroupStrategies[].facts.intelligence.metric` | string; identifies the published intelligence metric. |
| `modelGroupStrategies[].facts.price` | object; binds the price fact. |
| `modelGroupStrategies[].facts.price.priceBlend` | object; weights input and output token prices. |
| `modelGroupStrategies[].facts.price.priceBlend.inputWeight` | integer; weights input token pricing. |
| `modelGroupStrategies[].facts.price.priceBlend.outputWeight` | integer; weights output token pricing. |
| `modelGroupStrategies[].facts.price.source` | "token-blend"; selects blended token pricing. |
| `modelGroupStrategies[].facts.time-per-task` | object; binds the time per task fact. |
| `modelGroupStrategies[].facts.time-per-task.metric` | string; identifies the published index the time per task is measured over. |
| `modelGroupStrategies[].language` | "strategy-tree.v1"; identifies the selection language. |
| `modelGroupStrategies[].strategy` | Strategy; selects and orders members. |
| `modelGroupStrategies[].strategy.pipeline` | array; applies selection steps in order. |
| `modelGroupStrategies[].strategy.pipeline[].filter` | predicate; excludes members failing its condition. |
| `modelGroupStrategies[].strategy.pipeline[].sort` | array; orders surviving members by its keys. |
| `modelGroupStrategies[].strategy.pipeline[].sort[].cost-per-task` | "asc" or "desc"; orders members by cost per task. |
| `modelGroupStrategies[].strategy.pipeline[].sort[].intelligence` | "asc" or "desc"; orders members by intelligence. |
| `modelGroupStrategies[].strategy.pipeline[].sort[].price` | "asc" or "desc"; orders members by blended token price. |
| `modelGroupStrategies[].strategy.pipeline[].sort[].time-per-task` | "asc" or "desc"; orders members by time per task. |
| `modelGroups[].modelGroupStrategy.facts` | object; binds the facts read by selection. |
| `modelGroups[].modelGroupStrategy.facts.cost-per-task` | object; binds the cost per task fact. |
| `modelGroups[].modelGroupStrategy.facts.cost-per-task.metric` | string; identifies the published index the cost per task is measured over. |
| `modelGroups[].modelGroupStrategy.facts.intelligence` | object; binds the intelligence fact. |
| `modelGroups[].modelGroupStrategy.facts.intelligence.metric` | string; identifies the published intelligence metric. |
| `modelGroups[].modelGroupStrategy.facts.price` | object; binds the price fact. |
| `modelGroups[].modelGroupStrategy.facts.price.priceBlend` | object; weights input and output token prices. |
| `modelGroups[].modelGroupStrategy.facts.price.priceBlend.inputWeight` | integer; weights input token pricing. |
| `modelGroups[].modelGroupStrategy.facts.price.priceBlend.outputWeight` | integer; weights output token pricing. |
| `modelGroups[].modelGroupStrategy.facts.price.source` | "token-blend"; selects blended token pricing. |
| `modelGroups[].modelGroupStrategy.facts.time-per-task` | object; binds the time per task fact. |
| `modelGroups[].modelGroupStrategy.facts.time-per-task.metric` | string; identifies the published index the time per task is measured over. |
| `modelGroups[].modelGroupStrategy.language` | "strategy-tree.v1"; identifies the selection language. |
| `modelGroups[].modelGroupStrategy.strategy` | Strategy; selects and orders members. |
| `modelGroups[].modelGroupStrategy.strategy.pipeline` | array; applies selection steps in order. |
| `modelGroups[].modelGroupStrategy.strategy.pipeline[].filter` | predicate; excludes members failing its condition. |
| `modelGroups[].modelGroupStrategy.strategy.pipeline[].sort` | array; orders surviving members by its keys. |
| `modelGroups[].modelGroupStrategy.strategy.pipeline[].sort[].cost-per-task` | "asc" or "desc"; orders members by cost per task. |
| `modelGroups[].modelGroupStrategy.strategy.pipeline[].sort[].intelligence` | "asc" or "desc"; orders members by intelligence. |
| `modelGroups[].modelGroupStrategy.strategy.pipeline[].sort[].price` | "asc" or "desc"; orders members by blended token price. |
| `modelGroups[].modelGroupStrategy.strategy.pipeline[].sort[].time-per-task` | "asc" or "desc"; orders members by time per task. |

| Field | Meaning |
| --- | --- |
| `parameterDomainDefinitions[].bindingScope` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomainDefinitions[].bindingScope.kind` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomainDefinitions[].bindingScope.upstreams` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomainDefinitions[].bindingScope.upstreams[].providerApiId` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomainDefinitions[].bindingScope.upstreams[].upstreamModelId` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |


### Cross-dialect semantic features

A client-dialect convention with no carrier on a cross-dialect target is a flat
rejection unless a reviewed degradation names it. The closed vocabulary:

| `semanticFeatureId` | Convention |
| --- | --- |
| `advisory.provider-hint` | A provider-specific hint the target has no counterpart for. |
| `operational.provider-preference` | A provider-routing preference the target cannot honour. |
| `advisory.public-dialect-beta` | An `anthropic-beta` value the target has no native counterpart for. |
| `advisory.prompt-cache-breakpoint` | A `cache_control` breakpoint the target cannot place. |
| `advisory.tool-deferral` | A tool's `defer_loading`: the target cannot defer a tool, so it loads every declared tool with the request. |
| `advisory.request-metadata` | Anthropic's `metadata` block. |
| `advisory.reasoning-control` | An adaptive reasoning mode with no bound domain on this Group. |
| `advisory.reasoning-effort` | A named reasoning effort with no bound domain on this Group. |
| `advisory.reasoning-display` | An Anthropic reasoning display policy. `omitted` is `approximate` where the target already returns no thinking content; any other value is `omit`. |
| `operational.context-management-edit` | An Anthropic context-management edit (e.g. `clear_thinking`). |
| `operational.instruction-placement` | A non-leading system/instruction turn the target's wire shape cannot place in-line. |

### Narrowing, not widening

A Deployment's compiled `fidelityAdmission` is Deployment-wide policy; a Group
serving that Deployment on one client dialect can only remove from it, never
add. The compiler intersects the Deployment's `requestModes` and
`degradationDecisions` against the projection contract's `fidelityCeiling`
(`allowedRequestModes`, `allowedDegradationIds`, and `reportCarriers`); if
`best_effort` survives with no decisions left, the Group falls back to
`strict`. A stricter client dialect can therefore sit on the same Deployment
as a relaxed one — the Group, not the Deployment, is where a dialect's ceiling
is enforced.

The same rule governs the public wire tuple. A projection may explicitly list
reviewed `targetOperationIds`; a Group on it may then name one
`targetOperationId` without changing its public protocol/dialect wire tuple.
Omission leaves the projection's own semantic operation in force.

### Worked example: a Google Messages Group

`anthropic-fixture-google-thinking-budget-messages` in
[`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json)
serves the synthetic Fixture google thinking budget on the Anthropic Messages dialect, and is the second
Group in [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc). Its
`operation.fidelityAdmission.defaultMode` is `best_effort`, and its
`degradationDecisions` admit the eleven decisions its tenant fidelity policy
approves for Messages, the display policy twice because its omitted and
non-omitted values decide differently. For example, an unbound
`reasoning.effort` reports
`provider.degradation.google.reasoning_effort_omitted` with action
`provider_default`, and a non-leading instruction reports
`provider.degradation.google.non_leading_instruction_hoisted` with action
`approximate`. Its `effectiveBehaviorBindings` bind
`behavior.google.generate-content.reasoning.v2` to the model-specific
`domain.google.fixture-google-thinking-budget.thinking-level.v2`, while the projection
contract's own `behaviorCeiling` binds the same behavior to the generic
`domain.google.thinking-level.v2` — the Group narrows the reasoning domain to
the exact model it serves, the same way it narrows fidelity admission.

## The adapter registry

The widest thing each reviewed adapter can do, before any catalogue route or
tenant narrows it.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `registries.adapter` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `registries.adapter`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the adapter registry snapshot boundary so readers never have to guess its shape. |
| `revisionInputs` | The reviewed authority this snapshot was taken from. |
| `revisionInputs.authorityRevision` | The exact authority revision, so a snapshot can be traced back to its source. |
| `manifests` | One manifest per reviewed adapter: the widest thing that adapter can do, before any tenant narrows it. |
| `manifests[].schemaVersion` | Version the manifest shape. |
| `manifests[].adapterId` | Stable authority for the adapter. |
| `manifests[].adapterVersion` | Pins the exact reviewed contract version. |
| `manifests[].trustedImplementationId` | The reviewed executable this manifest stands for. |
| `manifests[].operations` | One contract per operation the adapter can serve. |
| `manifests[].operations[].operationId` | The semantic operation being described. |
| `manifests[].operations[].providerDialectId` | The provider wire protocol the adapter speaks. |
| `manifests[].operations[].nativeOperationIds` | Every provider operation the adapter may use to serve it. |
| `manifests[].operations[].authProfileId` | How the credential is presented on the wire. |
| `manifests[].operations[].requestContractId` | The reviewed encoder for the outbound request. |
| `manifests[].operations[].responseContractId` | The reviewed decoder for the response. |
| `manifests[].operations[].streamContractId` | The reviewed decoder for the streamed response. |
| `manifests[].operations[].replayContractId` | The reviewed rule for replaying prior assistant turns back to this provider. |
| `manifests[].operations[].replayRetentionMs` | The reviewed upper bound on how long replayable state stays valid upstream; hosts may only narrow it. |
| `manifests[].operations[].errorContractId` | The reviewed mapping from provider errors to ours. |
| `manifests[].operations[].continuationDomainIds` | The conversation state spaces the adapter can express continuations in. |
| `manifests[].operations[].continuationPolicyIds` | The reconstruction rules it can apply within those spaces. |
| `manifests[].operations[].behaviorCeiling` | The widest behavior set this adapter can support; catalogue routes and tenants can only narrow it. |
| `manifests[].operations[].behaviorCeiling[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `manifests[].operations[].behaviorCeiling[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `manifests[].operations[].behaviorCeiling[].parameterBindings[].parameterDomainId` | The widest reviewed value domain this adapter permits for that parameter. |
| `manifests[].operations[].behaviorCeiling[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `manifests[].operations[].degradationRules` | Every loss this adapter knows how to take and disclose; a rule is inert until a tenant policy approves it. |
| `manifests[].operations[].degradationRules[].degradationId` | Identifies the adapter-owned rule so tenant policy and compiled decisions can name it. |
| `manifests[].operations[].degradationRules[].operationId` | Limits the rule to one semantic operation. |
| `manifests[].operations[].degradationRules[].defaultEligible` | Optional literal `false` retained in the sealed declaration. It does not distinguish omitted fidelity from explicit `best_effort`. |
| `manifests[].operations[].degradationRules[].when` | The exact request condition that triggers the rule. |
| `manifests[].operations[].degradationRules[].when.canonicalPath` | The canonical request field the convention arrives on. |
| `manifests[].operations[].degradationRules[].when.semanticFeatureId` | The closed client-dialect convention the rule answers for. |
| `manifests[].operations[].degradationRules[].action` | What the rule does with the field: drop it, fall back to the provider default, or carry it forward in a changed shape. |
| `manifests[].operations[].degradationRules[].semanticClass` | Whether losing the field changes advice to the provider or changes how the request operates. |
| `manifests[].operations[].degradationRules[].resultContract` | How the loss is disclosed to the caller. |
| `manifests[].operations[].degradationRules[].resultContract.kind` | Commits the rule to reporting the loss rather than silently applying it. |
| `manifests[].operations[].degradationRules[].resultContract.reportCode` | The stable code the caller reads back on the report carrier. |
| `manifests[].operations[].reportCarriers` | The reviewed channels a degradation report may travel on. |
| `manifests[].operations[].reportCarriers[].contractVersion` | Pins the disclosure format the carrier speaks. |
| `manifests[].operations[].reportCarriers[].clientDialectId` | The client dialect this carrier belongs to. |
| `manifests[].operations[].reportCarriers[].reportCarrierId` | The exact carrier the report is written to. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |

## The behavior contract registry

The vocabulary every behavior binding selects from: what a behavior means,
and the reviewed value spaces its parameters accept.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `registries.behaviorContract` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `registries.behaviorContract`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the behavior registry snapshot boundary so readers never have to guess its shape. |
| `revisionInputs` | The reviewed authority this snapshot was taken from. |
| `revisionInputs.authorityRevision` | The exact authority revision, so a snapshot can be traced back to its source. |
| `behaviorContracts` | The vocabulary every binding elsewhere selects from: what a behavior means, independent of who implements it. |
| `behaviorContracts[].behaviorContractId` | Stable authority for the behavior. |
| `behaviorContracts[].capabilityId` | The capability the behavior contributes to. |
| `behaviorContracts[].semanticOperationId` | The operation the behavior is defined for. |
| `behaviorContracts[].phase` | The request lifecycle stage the behavior acts in. |
| `behaviorContracts[].area` | The part of the conversation the behavior touches. |
| `behaviorContracts[].parameterRequirements` | The parameters a binding must or may supply a domain for. |
| `behaviorContracts[].parameterRequirements[].parameterId` | The parameter being declared. |
| `behaviorContracts[].parameterRequirements[].required` | Whether a binding is invalid without a domain for it. |
| `behaviorContracts[].requiredBehaviorContractIds` | Behaviors that must also be bound for this one to mean anything. |
| `parameterDomains` | The reviewed value spaces a binding may point a parameter at. |
| `parameterDomains[].parameterDomainId` | Stable authority for the domain. |
| `parameterDomains[].parameterId` | The parameter the domain constrains. |
| `parameterDomains[].domain` | The values that parameter accepts. |
| `parameterDomains[].domain.kind` | Whether the domain is a closed list or a numeric range. |
| `parameterDomains[].domain.values` | The accepted values of a closed list. |
| `parameterDomains[].domain.maximum` | Highest accepted value of a range. |
| `parameterDomains[].domain.minimum` | Lowest accepted value of a range. |
| `parameterDomains[].domain.step` | The granularity accepted within the range. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |

| Field | Meaning |
| --- | --- |
| `parameterDomains[].bindingScope` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomains[].bindingScope.kind` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomains[].bindingScope.upstreams` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomains[].bindingScope.upstreams[].providerApiId` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `parameterDomains[].bindingScope.upstreams[].upstreamModelId` | Explicit domain authority: named upstreams, ceiling-only, or trusted unscoped policy; the pair uses ProviderApi and actual upstream model ids. |
| `upstreamCapabilities` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].adapterManifestRef` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].adapterManifestRef.adapterId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].adapterManifestRef.adapterVersion` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].modelId` | Exact reviewed canonical model identity used for fallback membership and ModelGroup filters. |
| `upstreamCapabilities[].endpointId` | Exact reviewed Endpoint identity used for installed prices and strategy price facts. |
| `upstreamCapabilities[].native` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.adapterId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.adaptiveThinking` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.disabledThinking` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.midConversationSystem` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.outputEffort` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.thinkingBlock` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.omittedReasoning` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.parallelToolUse` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.stopSequences` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.thinkingBudget` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.reasoningEffort` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.thinkingBudgetField` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.messagesWire.toolChoice` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].native.converseWire` | As `endpoints[].native.converseWire`. |
| `upstreamCapabilities[].native.converseWire.namedToolChoice` | As `endpoints[].native.converseWire.namedToolChoice`. |
| `upstreamCapabilities[].native.converseWire.toolResultStatus` | As `endpoints[].native.converseWire.toolResultStatus`. |
| `upstreamCapabilities[].providerApiId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].behaviorBindings` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].behaviorBindings[].behaviorContractId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].behaviorBindings[].parameterBindings` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].behaviorBindings[].parameterBindings[].parameterDomainId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].behaviorBindings[].parameterBindings[].parameterId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].degradationIds` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].nativeOperationId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].routes[].hostDefaultReasoningEffort` | The reviewed host's named omitted-effort default; compiled routes must preserve this fact exactly, including absence. |
| `upstreamCapabilities[].routes[].optionalSchemaProperties` | When a closed JSON schema leaves properties optional, this route enforces it with `strict: true` (`with-strict`) or with the flag omitted (`without-strict`). Omission of the fact means unverified. |
| `upstreamCapabilities[].routes[].strictSchemaRefuses` | The keywords and string formats this route refuses in a strict schema, of those most hosts take. Omission of the fact means it refuses none of them. |
| `upstreamCapabilities[].routes[].thinkingBudgetLevels` | The reviewed host's budget for each named thinking level; compiled routes must preserve this fact exactly, including absence. |
| `upstreamCapabilities[].routes[].thinkingBudgetLevels[].effort` | A named reasoning effort the route takes. |
| `upstreamCapabilities[].routes[].thinkingBudgetLevels[].budgetTokens` | The thinking budget, in tokens, that the level stands for. |
| `upstreamCapabilities[].routes[].stopSequencesRefused` | Whether the reviewed host refuses stop sequences on this route; compiled routes must preserve this fact exactly, including absence. |
| `upstreamCapabilities[].routes[].stopSequencesAnswerOnly` | Whether reviewed live evidence shows the reasoning host ends only the answer at a stop sequence on this route; compiled routes must preserve this fact exactly, including absence. |
| `upstreamCapabilities[].routes[].maxToolDefinitions` | Maximum number of tools the caller can declare in one request to this route. |
| `upstreamCapabilities[].routes[].requiresExplicitToolChoice` | When true, a request declaring tools must require a tool, name one, or disable tool selection. Automatic selection is unavailable. |
| `upstreamCapabilities[].routes[].operationId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |
| `upstreamCapabilities[].upstreamModelId` | Reviewed upstream capability declaration, keyed by ProviderApi and upstream model; routes grant contracts and domains, and native records exact wire facts including absence. |

## The projection contract registry

Each installed client dialect: how it is encoded, and the widest posture any
Group on it may take.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `registries.projectionContract` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `registries.projectionContract`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the projection registry snapshot boundary so readers never have to guess its shape. |
| `revisionInputs` | The reviewed authority this snapshot was taken from. |
| `revisionInputs.authorityRevision` | The exact authority revision, so a snapshot can be traced back to its source. |
| `contracts` | One contract per installed client dialect: how it is encoded and the widest posture any Group on it may take. |
| `contracts[].projectionContractId` | Identifies the installed projection. |
| `contracts[].projectionContractVersion` | Pins the exact reviewed version of that projection. |
| `contracts[].clientDialectId` | The client dialect callers reach it on. |
| `contracts[].semanticOperationId` | The canonical operation this client dialect means by default. |
| `contracts[].targetOperationIds` | The closed extra canonical targets a Group on this projection may name; omission permits only the semantic operation. |
| `contracts[].nativeProtocolId` | The public codec’s own wire protocol; it is not the selected provider target. |
| `contracts[].nativeOperationId` | The public codec’s own wire operation; it is not the selected provider target. |
| `contracts[].requestContractId` | The reviewed request decoder this projection uses. |
| `contracts[].responseContractId` | The reviewed response encoder this projection uses. |
| `contracts[].streamContractId` | The reviewed streaming encoder this projection uses. |
| `contracts[].replayContractId` | The reviewed rule for replaying prior assistant turns back to the provider. |
| `contracts[].errorContractId` | The reviewed error shape this projection returns. |
| `contracts[].continuationDomainId` | The conversation state space continuations are expressed in. |
| `contracts[].continuationPolicyId` | How a continued turn reconstructs that state. |
| `contracts[].trustedImplementationId` | The reviewed executable projection; never reconstructed from a dialect or provider name. |
| `contracts[].trustedImplementationVersion` | Pins the exact reviewed build of that implementation. |
| `contracts[].requestInputOmissions` | Reviewed Chat history omissions, separate from provider request admission; actual unsigned reasoning echoes are omitted and disclosed before dispatch, including under strict. |
| `contracts[].responseOutputOmissions` | Reviewed output-only losses, separate from request admission; actual loss is disclosed even under strict. |
| `contracts[].responseOutputOmissions[].kind` | The approved loss. Encrypted reasoning, an Anthropic thinking signature or redacted thinking is left out while visible reasoning and its summary stay. `chat-block-order` moves blocks a buffered Chat message cannot place, under best effort only. |
| `contracts[].responseOutputOmissions[].providerDialectId` | The actual selected native wire to which this omission applies. |
| `contracts[].responseOutputOmissions[].reportCarrierId` | Complete fidelity report in headers when known before commitment, and terminal `x-tokedex-fidelity-v1` metadata for streams; never terminal buffering. |
| `contracts[].behaviorCeiling` | The widest behavior set any Group on this projection may expose; a Group can only narrow it. |
| `contracts[].behaviorCeiling[].behaviorContractId` | Names the behavior definition this binding selects from the behavior registry. |
| `contracts[].behaviorCeiling[].parameterBindings` | Selects the reviewed domain for each parameter the behavior definition declares; empty when it declares none. |
| `contracts[].behaviorCeiling[].parameterBindings[].parameterDomainId` | The widest reviewed value domain this projection permits for that parameter. |
| `contracts[].behaviorCeiling[].parameterBindings[].parameterId` | The behavior parameter being bound. |
| `contracts[].fidelityCeiling` | The widest request-side fidelity posture any Group on this projection may admit. |
| `contracts[].fidelityCeiling.allowedRequestModes` | The admission modes a caller may request here; strict is always among them. |
| `contracts[].fidelityCeiling.allowedDegradationIds` | The only request-side degradation rules this client dialect may admit. |
| `contracts[].fidelityCeiling.reportCarriers` | The reviewed request-side degradation report channels; output omissions declare their carrier separately. |
| `contracts[].fidelityCeiling.reportCarriers[].contractVersion` | Pins the disclosure format the carrier speaks. |
| `contracts[].fidelityCeiling.reportCarriers[].clientDialectId` | The client dialect this carrier belongs to. |
| `contracts[].fidelityCeiling.reportCarriers[].reportCarrierId` | The exact carrier the report is written to. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |

## The routing strategy registry

The sealed retry and failover strategies. Group authoring may narrow one; it
can never widen one.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `registries.routingStrategy` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `registries.routingStrategy`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the routing registry snapshot boundary so readers never have to guess its shape. |
| `revisionInputs` | The reviewed authority this snapshot was taken from. |
| `revisionInputs.authorityRevision` | The exact authority revision, so a snapshot can be traced back to its source. |
| `strategies` | The sealed retry and failover strategies; Group authoring may narrow one but never widen it. |
| `strategies[].routingStrategyId` | Identifies the sealed strategy. |
| `strategies[].routingStrategyVersion` | Pins the exact reviewed version of that strategy. |
| `strategies[].maximumNativeAttempts` | The hard ceiling on upstream attempts one request may make. |
| `strategies[].withinGroupRetryableFailureClasses` | Failures that may be retried against the same deployment. |
| `strategies[].fallbackEligibleFailureClasses` | Failures that may move the request to another deployment. |
| `strategies[].followUpRetry` | How a follow-up turn retries the deployment it is on before it moves on, to keep the provider's prompt cache; absent when the strategy never retries in place. |
| `strategies[].followUpRetry.attemptsPerDeployment` | The most native calls one visit to a deployment makes on a follow-up turn (2 to 8). |
| `strategies[].followUpRetry.backoffMs` | The wait before each retry, in milliseconds: one fewer entry than attemptsPerDeployment. |
| `strategies[].followUpRetry.maxRetryAfterMs` | The longest provider Retry-After a retry waits for; a longer one moves to the next deployment. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |

## The ModelGroup strategy registry

The sealed cross-model selection strategies a ModelGroup names. A ModelGroup
may narrow a strategy's fallback classes and attempt ceiling; it can never
widen them. Cost and quality rank by the reviewed model metadata, so
generation refuses a ModelGroup that names them unless captured metadata
covers every member:
- **cost:** an agreed input and output price on every Endpoint the member's
  DeploymentGroups reach;
- **quality:** a `rankingVariantId` whose index is published and measured, at
  the metric the strategy pins.

Hosts check the same rules against their pinned metadata at load. A gap there
makes only that ModelGroup unavailable (`model-metadata-gap`).

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `registries.modelGroupStrategy` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `registries.modelGroupStrategy`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the ModelGroup strategy registry snapshot boundary so readers never have to guess its shape. |
| `revisionInputs` | The reviewed authority this snapshot was taken from. |
| `revisionInputs.authorityRevision` | The exact authority revision, so a snapshot can be traced back to its source. |
| `strategies` | The sealed cross-model selection strategies; a ModelGroup may narrow one but never widen it. |
| `strategies[].maximumNativeAttempts` | The hard ceiling on upstream attempts one request may make across all candidates. |
| `strategies[].fallbackEligibleFailureClasses` | Failures that may move a request to the next candidate model before commitment. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |
| `strategies[].facts` | object; declared static fact sources. |
| `strategies[].id` | string; reviewed strategy identity. |
| `strategies[].language` | string; strategy language. |
| `strategies[].strategy` | object; selection pipeline. |
| `strategies[].version` | string; reviewed strategy version. |
| `strategies[].facts.cost-per-task` | object; binds the cost per task fact. |
| `strategies[].facts.cost-per-task.metric` | string; identifies the published index the cost per task is measured over. |
| `strategies[].facts.intelligence` | object; binds the intelligence fact. |
| `strategies[].facts.intelligence.metric` | string; identifies the published intelligence metric. |
| `strategies[].facts.price` | object; binds the price fact. |
| `strategies[].facts.price.priceBlend` | object; weights input and output token prices. |
| `strategies[].facts.price.priceBlend.inputWeight` | integer; weights input token pricing. |
| `strategies[].facts.price.priceBlend.outputWeight` | integer; weights output token pricing. |
| `strategies[].facts.price.source` | "token-blend"; selects blended token pricing. |
| `strategies[].facts.time-per-task` | object; binds the time per task fact. |
| `strategies[].facts.time-per-task.metric` | string; identifies the published index the time per task is measured over. |
| `strategies[].strategy.pipeline` | array; applies selection steps in order. |
| `strategies[].strategy.pipeline[].filter` | predicate; excludes members failing its condition. |
| `strategies[].strategy.pipeline[].sort` | array; orders surviving members by its keys. |
| `strategies[].strategy.pipeline[].sort[].cost-per-task` | "asc" or "desc"; orders members by cost per task. |
| `strategies[].strategy.pipeline[].sort[].intelligence` | "asc" or "desc"; orders members by intelligence. |
| `strategies[].strategy.pipeline[].sort[].price` | "asc" or "desc"; orders members by blended token price. |
| `strategies[].strategy.pipeline[].sort[].time-per-task` | "asc" or "desc"; orders members by time per task. |

## The model metadata

List prices per Endpoint and the Artificial Analysis Intelligence Index per
model variant, sealed in the same generation run as the catalogue and from the
same offering snapshot. Its revision inputs name the metadata capture and the
projection contract and bind the full price ledger, not the catalogue itself, so resealing the catalogue for
an authoring change leaves this artifact's digest alone. Until an approved
model metadata capture lands, the committed artifact is empty and every
consumer treats every model as unpriced and unscored.

Resolved catalogue price versions use `catalogue:<priceLedgerDigest>@<entry-start>`,
with `unknown` for an unknown start. This ledger-based price identity is distinct
from the metadata's content revision: snapshot or projection provenance alone
can change the content revision without changing a price version.

Prices are canonical decimal strings of US dollars per million tokens, with
at most six places. The base and cache rates come from the capture. Tiers come
from the capture or a reviewed vendor page with matching base rates. Long
cache writes, hosted-tool fees and a confirmed free price come from reviewed
vendor pages. `sources` records where each set of rates came from.

Annotated example: [`compiled.annotated.v1.jsonc`](./compiled.annotated.v1.jsonc), section `modelMetadata` ·
generated: [`compiled.v1.json`](../../../catalogue/test/expected/compiled.v1.json), section `modelMetadata`

| Path | Meaning |
| --- | --- |
| `schemaVersion` | Version the model metadata boundary so readers never have to guess its shape. |
| `revisionInputs` | What this metadata was sealed from; none of it moves when only the catalogue is resealed. |
| `revisionInputs.metadataSnapshotDigest` | Seals the model metadata capture; null only while none has been approved, and then the artifact must be empty. |
| `revisionInputs.projectionDigest` | The projection contract that decided which offerings became which Endpoints and variants. |
| `revisionInputs.priceLedgerDigest` | Required digest of the full authored price ledger, including retired Endpoints, historical entries and their provenance. |
| `revisionInputs.generatorContractVersion` | Exactly `model-metadata-generator.v5`; earlier generator contracts are not accepted. |
| `priceUnit` | The unit every price is in: US dollars per million tokens. |
| `qualityMetric` | The quality measure a quality ModelGroup strategy names. |
| `rankingAsOf` | The instant each Endpoint's prices and sources are read from its schedule, so cost ranking reads one card on every host: the end of the latest UTC day any schedule entry's sources are dated. Null only when no Endpoint is priced. |
| `endpoints` | List prices per Endpoint, sorted by id; every offering an Endpoint carries must quote the same prices. `prices` and `sources` are the card of the schedule entry in effect at `rankingAsOf`. |
| `endpoints[].endpointId` | The catalogue Endpoint these prices belong to. |
| `endpoints[].prices` | The Endpoint's list prices, each a canonical decimal string of at most six places. |
| `endpoints[].prices.input` | The price of an uncached input token. |
| `endpoints[].prices.output` | The price of an output token, reasoning included. |
| `endpoints[].prices.cachedInput` | The price of a cache-read input token; null when it is billed at the input rate. |
| `endpoints[].prices.cacheWrite` | The price of a cache-write input token at the provider's default cache lifetime; null when it is billed at the input rate. |
| `endpoints[].prices.cacheWriteLong` | The price of a cache-write input token with extended retention. Null uses the cacheWrite rate. |
| `endpoints[].prices.tiers` | Long-context tiers, ascending; empty for a flat price. The tier the request's whole input selects reprices the whole request. |
| `endpoints[].prices.tiers[].aboveInputTokens` | The tier applies once the request's input, cache reads and writes included, is strictly greater than this many tokens. |
| `endpoints[].prices.tiers[].input` | The tier's rates, with the same meanings and defaults as the base rates. |
| `endpoints[].prices.tiers[].output` | The tier's output rate. |
| `endpoints[].prices.tiers[].cachedInput` | The tier's cache-read rate. |
| `endpoints[].prices.tiers[].cacheWrite` | The tier's cache-write rate. |
| `endpoints[].prices.tiers[].cacheWriteLong` | The tier's extended-retention cache-write rate. |
| `endpoints[].prices.toolCalls` | The per-call fee of each hosted tool the route bills on top of tokens, in US dollars per call; a tool absent here has no known price. |
| `endpoints[].prices.toolCalls.web_search` | A web search. |
| `endpoints[].prices.toolCalls.file_search` | A file search. |
| `endpoints[].prices.toolCalls.code_interpreter` | A code interpreter session. |
| `endpoints[].prices.toolCalls.image_generation` | An image generation call. |
| `endpoints[].sources` | Where each group of prices came from. |
| `endpoints[].sources.rates` | The base, cache-read and cache-write rates: from the capture of that day, or from the provider's own pricing page for an offering the capture cannot hold. |
| `endpoints[].sources.rates.kind` | `capture` for rates read from the capture, or `reviewed` for rates read from the provider's page. |
| `endpoints[].sources.rates.capturedAt` | The UTC day the capture read the rates. |
| `endpoints[].sources.rates.documentation` | The provider's page that reviewed rates were read from. |
| `endpoints[].sources.rates.retrievedAt` | The UTC day that page was read. |
| `endpoints[].sources.tiers` | The source of the long-context tiers when the card defines them. |
| `endpoints[].sources.tiers.kind` | `capture` for database rates or `reviewed` for documented vendor rates. |
| `endpoints[].sources.tiers.capturedAt` | The UTC day the capture read the tiers. |
| `endpoints[].sources.tiers.documentation` | The vendor page used for reviewed tiers. |
| `endpoints[].sources.tiers.retrievedAt` | The UTC day the vendor page was read. |
| `endpoints[].sources.cacheWriteLong` | The documented extended-retention cache-write rates. |
| `endpoints[].sources.cacheWriteLong.kind` | Reviewed by hand from the vendor's page. |
| `endpoints[].sources.cacheWriteLong.documentation` | The vendor page the value was read from. |
| `endpoints[].sources.cacheWriteLong.retrievedAt` | The day the page was read. |
| `endpoints[].sources.toolCalls` | The hosted-tool fees, which the capture does not carry. |
| `endpoints[].sources.toolCalls.kind` | Reviewed by hand from the vendor's page. |
| `endpoints[].sources.toolCalls.documentation` | The vendor page the fees were read from. |
| `endpoints[].sources.toolCalls.retrievedAt` | The day the page was read. |
| `endpoints[].sources.free` | A reviewed confirmation that a zero input and output price is a real zero, which the capture cannot tell from a placeholder. |
| `endpoints[].sources.free.kind` | Reviewed by hand from the vendor's page. |
| `endpoints[].sources.free.documentation` | The vendor page that lists the model as free. |
| `endpoints[].sources.free.retrievedAt` | The day the page was read. |
| `endpoints[].schedule` | The Endpoint's dated prices, ascending by start. Each entry is a whole card, in effect from its start until the next entry's. |
| `endpoints[].schedule[].offPeak` | Optional reviewed alternate, selected after the dated entry by UTC window or explicit holiday-date membership. Tiered routes cannot carry it. The flat listing and ranking keep the base card; the resolved alternate version adds `#off-peak` to the full-ledger-based version. |
| `endpoints[].schedule[].offPeak.prices` | Complete alternate token card, inheriting the entry's hosted-tool fees. |
| `endpoints[].schedule[].offPeak.prices.input` | Alternate USD per million input tokens. |
| `endpoints[].schedule[].offPeak.prices.output` | Alternate USD per million output tokens. |
| `endpoints[].schedule[].offPeak.prices.cachedInput` | Alternate cache-read rate; null uses alternate input. |
| `endpoints[].schedule[].offPeak.prices.cacheWrite` | Alternate cache-write rate; null uses alternate input. |
| `endpoints[].schedule[].offPeak.prices.cacheWriteLong` | Alternate one-hour cache-write rate; null uses alternate cache-write. |
| `endpoints[].schedule[].offPeak.prices.tiers` | Must be empty; tiered alternate pricing is unsupported. |
| `endpoints[].schedule[].offPeak.prices.tiers[].aboveInputTokens` | Shared card schema field; rejected here because alternate tiers must be empty. |
| `endpoints[].schedule[].offPeak.prices.tiers[].input` | Shared card schema field; alternate tiers are rejected. |
| `endpoints[].schedule[].offPeak.prices.tiers[].output` | Shared card schema field; alternate tiers are rejected. |
| `endpoints[].schedule[].offPeak.prices.tiers[].cachedInput` | Shared card schema field; alternate tiers are rejected. |
| `endpoints[].schedule[].offPeak.prices.tiers[].cacheWrite` | Shared card schema field; alternate tiers are rejected. |
| `endpoints[].schedule[].offPeak.prices.tiers[].cacheWriteLong` | Shared card schema field; alternate tiers are rejected. |
| `endpoints[].schedule[].offPeak.prices.toolCalls` | Exactly the base card's fees; their provenance remains the entry's tool source. |
| `endpoints[].schedule[].offPeak.prices.toolCalls.web_search` | Inherited web-search fee. |
| `endpoints[].schedule[].offPeak.prices.toolCalls.file_search` | Inherited file-search fee. |
| `endpoints[].schedule[].offPeak.prices.toolCalls.code_interpreter` | Inherited code-interpreter fee. |
| `endpoints[].schedule[].offPeak.prices.toolCalls.image_generation` | Inherited image-generation fee. |
| `endpoints[].schedule[].offPeak.windows` | Canonical complement of authored peak windows, sorted by weekday and start, non-overlapping with adjacency merged. Runtime does not invert them. |
| `endpoints[].schedule[].offPeak.windows[].day` | UTC weekday, Monday 1 through Sunday 7. |
| `endpoints[].schedule[].offPeak.windows[].fromMinute` | Inclusive start minute, 0 through 1439. |
| `endpoints[].schedule[].offPeak.windows[].toMinute` | Exclusive end minute, greater than start and at most 1440. Midnight crossings are split across days. |
| `endpoints[].schedule[].offPeak.dates` | Sorted unique full UTC holiday dates that select the alternate all day, without annual recurrence. Weekly windows still apply in other years. |
| `endpoints[].schedule[].offPeak.source` | Reviewed provenance for alternate token rates and timing policy. Its date participates in source validation and exact emitted-endpoint ranking; holiday occurrence dates do not. |
| `endpoints[].schedule[].offPeak.source.kind` | Reviewed, not a captured base rate. |
| `endpoints[].schedule[].offPeak.source.documentation` | HTTPS page describing the alternate rates and timing policy. |
| `endpoints[].schedule[].offPeak.source.retrievedAt` | UTC source day; alternate billing changes are dated by current review evidence, not an unrelated newer capture. Provenance-only recapture preserves original ledger bytes. |
| `endpoints[].schedule[].offPeak.source.publishedZone` | Provenance text only; windows are already UTC. No timezone conversion or DST inference occurs at runtime. |
| `endpoints[].schedule[].start` | When the entry's prices took effect. Only the first entry may be unknown. |
| `endpoints[].schedule[].start.kind` | `unknown`: at every instant before the next entry. `first-observed`: the instant a capture or review first showed them. `documented`: the instant the cited page gives. |
| `endpoints[].schedule[].start.at` | The UTC instant, with milliseconds; absent for an unknown start. Never later than the latest day the entry's sources are dated. |
| `endpoints[].schedule[].start.documentation` | The page that gives a documented start. |
| `endpoints[].schedule[].prices` | The entry's prices, with the fields and meanings of the Endpoint's prices. |
| `endpoints[].schedule[].prices.input` | As `endpoints[].prices.input`, for this entry. |
| `endpoints[].schedule[].prices.output` | As `endpoints[].prices.output`, for this entry. |
| `endpoints[].schedule[].prices.cachedInput` | As `endpoints[].prices.cachedInput`, for this entry. |
| `endpoints[].schedule[].prices.cacheWrite` | As `endpoints[].prices.cacheWrite`, for this entry. |
| `endpoints[].schedule[].prices.cacheWriteLong` | As `endpoints[].prices.cacheWriteLong`, for this entry. |
| `endpoints[].schedule[].prices.tiers` | As `endpoints[].prices.tiers`, for this entry. |
| `endpoints[].schedule[].prices.tiers[].aboveInputTokens` | As `endpoints[].prices.tiers[].aboveInputTokens`, for this entry. |
| `endpoints[].schedule[].prices.tiers[].input` | As `endpoints[].prices.tiers[].input`, for this entry. |
| `endpoints[].schedule[].prices.tiers[].output` | As `endpoints[].prices.tiers[].output`, for this entry. |
| `endpoints[].schedule[].prices.tiers[].cachedInput` | As `endpoints[].prices.tiers[].cachedInput`, for this entry. |
| `endpoints[].schedule[].prices.tiers[].cacheWrite` | As `endpoints[].prices.tiers[].cacheWrite`, for this entry. |
| `endpoints[].schedule[].prices.tiers[].cacheWriteLong` | As `endpoints[].prices.tiers[].cacheWriteLong`, for this entry. |
| `endpoints[].schedule[].prices.toolCalls` | As `endpoints[].prices.toolCalls`, for this entry. |
| `endpoints[].schedule[].prices.toolCalls.web_search` | As `endpoints[].prices.toolCalls.web_search`, for this entry. |
| `endpoints[].schedule[].prices.toolCalls.file_search` | As `endpoints[].prices.toolCalls.file_search`, for this entry. |
| `endpoints[].schedule[].prices.toolCalls.code_interpreter` | As `endpoints[].prices.toolCalls.code_interpreter`, for this entry. |
| `endpoints[].schedule[].prices.toolCalls.image_generation` | As `endpoints[].prices.toolCalls.image_generation`, for this entry. |
| `endpoints[].schedule[].sources` | Where each group of the entry's prices came from, as the Endpoint's sources. |
| `endpoints[].schedule[].sources.rates` | As `endpoints[].sources.rates`, for this entry. |
| `endpoints[].schedule[].sources.rates.kind` | As `endpoints[].sources.rates.kind`, for this entry. |
| `endpoints[].schedule[].sources.rates.capturedAt` | As `endpoints[].sources.rates.capturedAt`, for this entry. |
| `endpoints[].schedule[].sources.rates.documentation` | As `endpoints[].sources.rates.documentation`, for this entry. |
| `endpoints[].schedule[].sources.rates.retrievedAt` | As `endpoints[].sources.rates.retrievedAt`, for this entry. |
| `endpoints[].schedule[].sources.tiers` | As `endpoints[].sources.tiers`, for this entry. |
| `endpoints[].schedule[].sources.tiers.kind` | As `endpoints[].sources.tiers.kind`, for this entry. |
| `endpoints[].schedule[].sources.tiers.capturedAt` | As `endpoints[].sources.tiers.capturedAt`, for this entry. |
| `endpoints[].schedule[].sources.tiers.documentation` | As `endpoints[].sources.tiers.documentation`, for this entry. |
| `endpoints[].schedule[].sources.tiers.retrievedAt` | As `endpoints[].sources.tiers.retrievedAt`, for this entry. |
| `endpoints[].schedule[].sources.cacheWriteLong` | As `endpoints[].sources.cacheWriteLong`, for this entry. |
| `endpoints[].schedule[].sources.cacheWriteLong.kind` | As `endpoints[].sources.cacheWriteLong.kind`, for this entry. |
| `endpoints[].schedule[].sources.cacheWriteLong.documentation` | As `endpoints[].sources.cacheWriteLong.documentation`, for this entry. |
| `endpoints[].schedule[].sources.cacheWriteLong.retrievedAt` | As `endpoints[].sources.cacheWriteLong.retrievedAt`, for this entry. |
| `endpoints[].schedule[].sources.toolCalls` | As `endpoints[].sources.toolCalls`, for this entry. |
| `endpoints[].schedule[].sources.toolCalls.kind` | As `endpoints[].sources.toolCalls.kind`, for this entry. |
| `endpoints[].schedule[].sources.toolCalls.documentation` | As `endpoints[].sources.toolCalls.documentation`, for this entry. |
| `endpoints[].schedule[].sources.toolCalls.retrievedAt` | As `endpoints[].sources.toolCalls.retrievedAt`, for this entry. |
| `endpoints[].schedule[].sources.free` | As `endpoints[].sources.free`, for this entry. |
| `endpoints[].schedule[].sources.free.kind` | As `endpoints[].sources.free.kind`, for this entry. |
| `endpoints[].schedule[].sources.free.documentation` | As `endpoints[].sources.free.documentation`, for this entry. |
| `endpoints[].schedule[].sources.free.retrievedAt` | As `endpoints[].sources.free.retrievedAt`, for this entry. |
| `models` | The Intelligence Index per model variant, sorted by model id. |
| `models[].modelId` | The catalogue Model. |
| `models[].variants` | One entry per variant the catalogue carries for this model, sorted by id. |
| `models[].variants[].variantId` | The catalogue variant, as the Endpoint's variants name it. |
| `models[].variants[].effort` | The effort label of the measurement the variant is published from; null when the measurement has none. |
| `models[].variants[].reasoning` | Whether the measured model is a reasoning model. |
| `models[].variants[].intelligenceIndex` | The sealed index value; null when none is published for this variant. |
| `models[].variants[].intelligenceIndex.value` | The index score. |
| `models[].variants[].intelligenceIndex.estimated` | Whether the source marks the score as estimated rather than measured; an unmarked score counts as estimated. |
| `models[].variants[].costPerTask` | The task-weighted mean USD cost per task (summed cost over summed task count) across every Intelligence Index component of the metric and version `qualityMetric` names, for this model at this effort; null unless every component is complete for this model and effort. |
| `models[].variants[].costPerTask.usd` | US dollars, as a canonical positive decimal of at most six places. |
| `models[].variants[].timePerTask` | The task-weighted mean agent wall time per task across those same components; null unless every component is complete for this model and effort. |
| `models[].variants[].timePerTask.seconds` | Seconds, a positive number published to one decimal place. |
| `revision` | Digest of revisionInputs alone; it changes only when the inputs change. |
| `contentDigest` | Digest sealing every semantic field in this artifact; comments and formatting stay deliberately outside it. |

## Revision-input variants

A catalogue revision is either projected from reviewed source records or
selected out of an existing catalogue, and the two carry different inputs. Both
permitted shapes are written out in
[`revision-inputs.variants.v1.jsonc`](./revision-inputs.variants.v1.jsonc).

## Private serving selection

| Field | Meaning |
| --- | --- |
| `receipt.serving.selection.fallbackTarget` | object; an outside-member native target with no selection keys; its strategy evidence header still carries `metadata@<digest>` when the strategy reads price or intelligence. |

---
title: Workload identity
description: Exchange your workload's identity token for short-lived Amazon Bedrock, OpenAI, Anthropic or Google Vertex AI credentials.
---

# Workload identity

Give the Router an identity token source, and it exchanges the token for short-lived provider credentials, so your workload holds no provider API key.

```ts tab=wi-open
import { readFile } from 'node:fs/promises';
import { Router } from '@tokedex/sdk';

// OPENAI_WORKLOAD_IDENTITY holds the principal, which names the source "pod".
const router = new Router({
  identitySources: {
    pod: { binding: 'OPENAI_WORKLOAD_IDENTITY', read: () => readFile('/var/run/secrets/tokens/openai/token', 'utf8') },
  },
});

const response = await router.responses.create({
  model: '{{models.openai}}',
  input: 'Reply with exactly the word "hello".',
});
for (const item of response.output) {
  if (item.type !== 'message') continue;
  for (const part of item.content) if (part.type === 'output_text') console.log(part.text);
}
```

```python tab=wi-open
from pathlib import Path

from tokedex import Router, RouterIdentitySource

# OPENAI_WORKLOAD_IDENTITY holds the principal, which names the source "pod".
token_file = Path("/var/run/secrets/tokens/openai/token")
sources = {"pod": RouterIdentitySource(binding="OPENAI_WORKLOAD_IDENTITY", read=token_file.read_text)}

with Router(identity_sources=sources) as router:
    response = router.responses.create(
        model="{{models.openai}}", input='Reply with exactly the word "hello".'
    )
    print(response.output_text)
```

```rust tab=wi-open
use std::sync::Arc;

use tokedex::{Router, RouterIdentitySource, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // OPENAI_WORKLOAD_IDENTITY holds the principal, which names the source "pod".
    let pod = RouterIdentitySource {
        binding: "OPENAI_WORKLOAD_IDENTITY".into(),
        read: Arc::new(|| Box::pin(async { std::fs::read_to_string("/var/run/secrets/tokens/openai/token").ok() })),
    };
    let router = Router::builder().identity_source("pod", pod).build()?;
    let request = wire::ResponsesRequest::new("{{models.openai}}", r#"Reply with exactly the word "hello"."#);
    let response = router.responses().create(request).await?;
    println!("{}", response.output_text());
    Ok(())
}
```

```text
hello
```

You need: a principal in `OPENAI_WORKLOAD_IDENTITY`, and an identity token the provider trusts. The call is sent to OpenAI and can incur charges.

## The principal

The principal is a JSON object in the provider's credential variable: the ids from the provider's console, and the name of the identity source to read. It holds no secret.

| Provider | Variable | Principal |
|---|---|---|
| OpenAI | `OPENAI_WORKLOAD_IDENTITY` | `{"identityProviderId":"…","serviceAccountId":"…","source":"pod"}`, with an optional `clientId` |
| Amazon Bedrock | `AWS_BEDROCK_WORKLOAD_IDENTITY` | `{"roleArn":"arn:aws:iam::000000000000:role/example","source":"pod"}`, with an optional `roleSessionName` (default `tokedex`) |
| Anthropic | `ANTHROPIC_WORKLOAD_IDENTITY` | `{"organizationId":"…","federationRuleId":"…","source":"pod"}`, with an optional `serviceAccountId` and `workspaceId` |
| Google Vertex AI | `VERTEX_WORKLOAD_IDENTITY` | `{"projectNumber":"123456789012","poolId":"gateway-pool","providerId":"cluster-oidc","source":"vertex"}`, with an optional `serviceAccountEmail` |

When both the principal and the provider's key are set, the Router uses the principal and ignores the key. A principal that fails never falls back to the key.

If you supply a credential callback, return [[undefined|None|None]] for every name you haven't configured. Returning a key for a workload identity variable makes the Router treat that key as a principal.

## Amazon Bedrock

Set `AWS_BEDROCK_REGION` to a public AWS region and use your IAM role ARN in the principal. Bind `pod` to `AWS_BEDROCK_WORKLOAD_IDENTITY` and read an OIDC token from its file on each refresh. Match the audience to the IAM identity provider and role trust policy, for example `sts.amazonaws.com`. See [Set up Amazon Bedrock](/gateway/workload-identity#set-up-amazon-bedrock) in the gateway docs for the role and token settings.

The Router exchanges the token with regional AWS STS and signs each Bedrock Runtime or Mantle request with temporary credentials. A configured principal overrides the key pair, session token and Bedrock API key. The Router uses only the declared source and never searches the host for AWS credentials.

## Google Vertex AI

Bind a source named `vertex` to `VERTEX_WORKLOAD_IDENTITY`. Read the current OIDC token from a private file on each refresh. Set `VERTEX_PROJECT` to the inference project ID. The identity pool can belong to a different project.

All Vertex AI routes in the shipped catalogue use the global endpoint. Setting `VERTEX_LOCATION` cannot switch a global route to a regional endpoint. Use it only if your catalogue already defines a regional route and exposes `VERTEX_LOCATION`.

The Router uses the Google STS bearer directly unless you set `serviceAccountEmail`. In that case only IAM receives the STS bearer and only the impersonated token reaches Vertex AI. A failed exchange never falls back to `VERTEX_SERVICE_ACCOUNT_JSON`. See [Set up Google Vertex AI](/gateway/workload-identity#set-up-google-vertex-ai) for the issuer, audience and permissions.

## Identity sources

Each source has a name, a `binding` (the one credential variable whose principal may name it) and a `read` callback that returns the current identity token, such as a projected Kubernetes service account token or a CI job's OIDC token. A principal can only name a source bound to its own variable.

A source that cannot give a token, or a refused exchange, moves the call on to the model's next provider, as a failed provider does.

Give each provider its own source, because a projected token has one audience. Use the audience trusted by your IAM role for Bedrock, `https://api.openai.com/v1` for OpenAI, `https://api.anthropic.com` for Anthropic and the audience your Google Cloud OIDC provider accepts for Vertex AI. [Workload identity](/gateway/workload-identity) in the gateway docs shows how to set up each provider and project the tokens.

## Anthropic tokens

The Router never sends again an identity token Anthropic accepted, and a new Router does not know which one its predecessor sent. After your process restarts, Anthropic calls fail over until the identity token rotates, so give Anthropic's token a short lifetime: 600 seconds on Kubernetes. Use one Router per identity token: processes that share a token file, such as forked workers, get one Anthropic token between them per rotation.

Next: [Provider keys](/sdk/provider-keys), [Errors, retries and timeouts](/sdk/errors-and-retries) or [Run through a gateway](/sdk/gateway).

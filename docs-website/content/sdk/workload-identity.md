---
title: Workload identity
description: Call OpenAI and Anthropic with short-lived tokens the Router gets for your workload's identity, such as a Kubernetes service account, in place of a provider API key.
---

# Workload identity

Give the Router an identity token source, and it exchanges the token at OpenAI or Anthropic for a short-lived token, so your workload holds no provider API key.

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
| Anthropic | `ANTHROPIC_WORKLOAD_IDENTITY` | `{"organizationId":"…","federationRuleId":"…","source":"pod"}`, with an optional `serviceAccountId` and `workspaceId` |

When both the principal and the provider's API key are set, the Router uses the principal and ignores the key. A principal that fails never falls back to the key.

## Identity sources

Each source has a name, a `binding` (the one credential variable whose principal may name it) and a `read` callback that returns the current identity token, such as a projected Kubernetes service account token or a CI job's OIDC token. A principal can only name a source bound to its own variable.

A source that cannot give a token, or a refused exchange, moves the call on to the model's next provider, as a failed provider does.

Give each provider its own source, because a token carries one audience: `https://api.openai.com/v1` for OpenAI, `https://api.anthropic.com` for Anthropic. [Workload identity](/gateway/workload-identity) in the gateway docs shows how to set up each provider and project the tokens.

## Anthropic tokens

The Router never sends again an identity token Anthropic accepted, and a new Router does not know which one its predecessor sent. After your process restarts, Anthropic calls fail over until the identity token rotates, so give Anthropic's token a short lifetime: 600 seconds on Kubernetes. Use one Router per identity token: processes that share a token file, such as forked workers, get one Anthropic token between them per rotation.

Next: [Provider keys](/sdk/provider-keys), [Errors, retries and timeouts](/sdk/errors-and-retries) or [Run through a gateway](/sdk/gateway).

---
title: Workload identity
description: Let the gateway call OpenAI and Anthropic with short-lived tokens it gets for its Kubernetes service account, in place of a stored provider API key.
---

# Workload identity

Give the gateway's Pods an identity token, and the gateway exchanges it at OpenAI or Anthropic for a short-lived token, so no long-lived provider API key is stored anywhere.

Add these values to `release-values.yaml` and apply them as [Deploy to production](/gateway/deploy) does:

```yaml
extraVolumes:
  - name: openai-identity
    projected:
      sources:
        - serviceAccountToken:
            path: token
            audience: https://api.openai.com/v1
            expirationSeconds: 3600
extraVolumeMounts:
  - name: openai-identity
    mountPath: /var/run/secrets/tokedex/openai
    readOnly: true
extraEnv:
  - name: TOKEDEX_IDENTITY_SOURCES
    value: '{"openai":{"file":"/var/run/secrets/tokedex/openai/token","binding":"OPENAI_WORKLOAD_IDENTITY"}}'
```

Then a credential admin saves this principal under `OPENAI_WORKLOAD_IDENTITY`, with the ids from your OpenAI organisation, as [Provider credentials](/gateway/provider-credentials#use-workload-identity-in-place-of-a-key) shows:

```json
{"identityProviderId":"<identity-provider-id>","serviceAccountId":"<service-account-id>","source":"openai"}
```

Requests to OpenAI's models now carry a token the gateway got for its own service account. **Connected** on **Providers** shows only that the principal is valid; a request to an OpenAI model, or a `workload identity for OPENAI_WORKLOAD_IDENTITY: minted` line in the gateway log, shows that the exchange works.

You need: a Kubernetes cluster running the gateway from the Helm chart, an OpenAI or Anthropic organisation where you can set up workload identity, and a credential admin on the gateway.

## How it works

- **Identity source.** A file holding an identity token, such as a projected Kubernetes service account token. You declare each one in `TOKEDEX_IDENTITY_SOURCES`, bound to one credential name.
- **Principal.** The ids the provider gave you, and the name of the identity source to use. A credential admin saves it under `OPENAI_WORKLOAD_IDENTITY` or `ANTHROPIC_WORKLOAD_IDENTITY`. It holds no secret.
- **Exchange.** When a request needs the provider, the gateway exchanges the source's token at the provider's own token endpoint, and sends the token it gets back in place of an API key.

The gateway exchanges only at OpenAI's and Anthropic's own token endpoints, for their own API addresses. A principal names a source, never a file, so only you choose which files the gateway reads.

## Set up the provider

Use the same audience on the provider and in the projected token. These values come from the providers' Kubernetes guides.

| | OpenAI | Anthropic |
|---|---|---|
| Where | **Organization settings → Security → Workload Identity Provider** on the OpenAI platform | **Workload identity** in the Claude Console |
| Issuer | Your cluster's issuer: `kubectl get --raw /.well-known/openid-configuration` prints it as `issuer` | The same |
| Signing keys | Upload the output of `kubectl get --raw /openid/v1/jwks`. A self-hosted cluster supports only uploaded keys | Paste the `keys` array from the same command into the issuer's inline JWKS when the cluster's issuer is not public |
| Audience | `https://api.openai.com/v1` | `https://api.anthropic.com`, set as the federation rule's audience |
| Subject | `system:serviceaccount:<namespace>:<service account>` | The same, as the federation rule's subject |
| Principal ids | `identityProviderId`, `serviceAccountId`, optional `clientId` | `organizationId`, `federationRuleId`, optional `serviceAccountId` and `workspaceId` |

With the install in [Deploy to production](/gateway/deploy), the subject is `system:serviceaccount:tokedex:tokedex`. Another release name or `serviceAccount.name` changes it, so read the service account with `kubectl get deploy -n <namespace> -o jsonpath='{..serviceAccountName}'`. Match the full subject, so other service accounts in the cluster cannot get the gateway's provider access.

When the cluster rotates its signing keys, upload or paste them again: neither provider fetches uploaded keys.

## Give each provider its own token

A projected token carries one audience, so give each provider its own volume, mount and source:

```yaml
extraVolumes:
  - name: openai-identity
    projected:
      sources:
        - serviceAccountToken:
            path: token
            audience: https://api.openai.com/v1
            expirationSeconds: 3600
  - name: anthropic-identity
    projected:
      sources:
        - serviceAccountToken:
            path: token
            audience: https://api.anthropic.com
            expirationSeconds: 600
extraVolumeMounts:
  - name: openai-identity
    mountPath: /var/run/secrets/tokedex/openai
    readOnly: true
  - name: anthropic-identity
    mountPath: /var/run/secrets/tokedex/anthropic
    readOnly: true
extraEnv:
  - name: TOKEDEX_IDENTITY_SOURCES
    value: '{"openai":{"file":"/var/run/secrets/tokedex/openai/token","binding":"OPENAI_WORKLOAD_IDENTITY"},"anthropic":{"file":"/var/run/secrets/tokedex/anthropic/token","binding":"ANTHROPIC_WORKLOAD_IDENTITY"}}'
```

`TOKEDEX_IDENTITY_SOURCES` is one JSON object. Each key is a source name of lowercase letters, digits, dots, dashes or underscores. Each value has exactly an absolute `file` path and the `binding` whose principal may name the source. The gateway refuses to start when the value is malformed, and says what is wrong.

## Anthropic tokens and restarts

The gateway never sends again an identity token Anthropic accepted, and waits for the source to rotate.

A restarted gateway does not know which token it last sent. Until the Pod's token rotates, Anthropic refuses its exchanges, and Anthropic's models fail over to another provider or fail. Kubernetes rotates a projected token at 80% of `expirationSeconds`, so keep Anthropic's at 600 seconds, the shortest Kubernetes allows: a restart then costs Anthropic calls for at most about eight minutes.

The gateway exchanges an OpenAI token as often as it needs, so OpenAI's projected token can keep a longer lifetime.

## Failure messages

| Where | What you see | Fix |
|---|---|---|
| Gateway start | `TOKEDEX_IDENTITY_SOURCES: …`, such as `a source name must be lowercase letters, digits, dots, dashes or underscores` | Correct the value as the message says, and apply it again |
| Saving a principal | `OPENAI_WORKLOAD_IDENTITY: the principal's source is not an identity source the deployer bound to OPENAI_WORKLOAD_IDENTITY` | Declare the source in `TOKEDEX_IDENTITY_SOURCES` with that binding, or name a source that has it |
| Saving a principal | `the workload identity principal needs serviceAccountId`, `… has a field it does not read; it reads …` or `… is not valid` | Write the principal with exactly the fields the message lists |
| Gateway log | `workload identity for OPENAI_WORKLOAD_IDENTITY: source openai: credential exchange failed: http status 401`, or another 4xx | The provider refused the token: check the issuer, signing keys, audience and subject on the provider. Just after a restart, Anthropic refuses until the token rotates |
| Gateway log | `… credential exchange failed: identity source unavailable` | The file is missing, empty or larger than 16 KiB: check the volume and mount |
| Gateway log | `… credential exchange failed: identity token already exchanged` | Anthropic already accepted this token, or an earlier exchange got no answer. Exchanges resume when the source rotates |
| Gateway log | `… credential exchange failed: network` or `timeout` | The gateway cannot reach the provider's token endpoint: check egress from the Pod |
| **Providers** (the tip on the key's warning icon), `tdx providers keys list` and the startup log | `Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.` The log puts the key's name first | The gateway uses the principal and never the key. Remove the key |
| The same places, for a key pool | `Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. It is used in place of this key pool, in the workspaces the pool serves.` | Nothing to fix. The pool's keys are ignored, but it still decides which workspaces get the provider. In a workspace it leaves out, the pool's row reads **Not used** and the principal's row **Not configured** |
| **Providers** ("Cannot be used" on the principal's row), `tdx providers keys list` and the startup log | `OPENAI_WORKLOAD_IDENTITY names an identity source that TOKEDEX_IDENTITY_SOURCES does not bind to it, so requests to OpenAI fail.` | Bind that source to the credential name, or remove the principal to use a key |
| The same places | `OPENAI_WORKLOAD_IDENTITY is not a valid workload identity principal, …` | Correct the principal, or remove it to use a key |
| The same places | `OPENAI_WORKLOAD_IDENTITY is stored, but this gateway cannot open it, …` | Save the principal again, or remove it to use a key |

While one of the last three messages shows, the key is not used.

While the exchange fails, a request for a model only that provider serves fails with `provider_configuration_error` when the provider refused the token or the source gave none, and with `provider_unavailable` or `provider_timeout` when the token endpoint returned a server error or no answer. The gateway logs each change in a binding's state once, not on every request.

## Recommendations

- **Remove the provider's API key once a request succeeds with the principal.** A leftover key is never used and only adds a warning.
- **Keep a separate federation rule and service account for the gateway.** A rule shared with other workloads lets them get the gateway's provider access.
- **Watch the gateway log after each signing-key rotation.** An `http status` 4xx there is the first sign that the provider still holds the old keys.

Next: [Provider credentials](/gateway/provider-credentials), [Deploy to production](/gateway/deploy) or [Troubleshooting](/gateway/troubleshooting).

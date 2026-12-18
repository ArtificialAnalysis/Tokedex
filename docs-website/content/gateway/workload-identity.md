---
title: Workload identity
description: Run the gateway on a host or in a container and exchange a token file for short-lived Amazon Bedrock, OpenAI, Anthropic or Google Vertex AI credentials.
---

# Workload identity

The gateway reads a token from a private file and exchanges it for short-lived provider credentials. You can run it on a host or in a container. Only the Helm examples below require Kubernetes.

Choose an issuer your provider trusts for this workload. Arrange for the issuer or its agent to renew the token in the file before it expires. Give the gateway read access at an absolute path. In a container, mount the directory read-only and use the path inside the container so the gateway sees replacements.

## Local example with Amazon Bedrock

After you [set up the IAM role](#set-up-amazon-bedrock), use the installed `tokedex-gateway` executable that matches your release. Start it directly so it reads the identity source setting.

```bash
export TOKEDEX_IDENTITY_SOURCES='{"bedrock":{"file":"/run/tokedex/bedrock/token","binding":"AWS_BEDROCK_WORKLOAD_IDENTITY"}}'
tokedex-gateway --local
```

The `tdx gateway run` shortcuts, including `--docker`, omit `TOKEDEX_IDENTITY_SOURCES` and do not mount token files. Use `tdx providers keys` to configure the running gateway. Keep the issuer’s token file private. Only the source name goes in the principal alongside the role ARN.

A credential admin saves `AWS_BEDROCK_REGION` (for example, `us-west-2`) and the following principal under `AWS_BEDROCK_WORKLOAD_IDENTITY`. Replace the example role ARN. Use the source name `bedrock` from the setting above.

```json
{"roleArn":"arn:aws:iam::000000000000:role/example","source":"bedrock"}
```

Use [Providers in the dashboard](/gateway/provider-credentials#use-workload-identity-in-place-of-a-key) or save the JSON as `principal.json` and run these commands with an authenticated `tdx` profile.

```bash
chmod 600 principal.json
tdx providers keys set --name AWS_BEDROCK_WORKLOAD_IDENTITY --value-file principal.json --setting AWS_BEDROCK_REGION=us-west-2
```

**Connected** confirms that the principal is valid and names a bound source. Send a request to a Bedrock model to test the exchange and signing. If the token is missing or AWS rejects it, the gateway ignores any static keys for that provider.

## Helm example with OpenAI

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

Requests to OpenAI's models now carry a token the gateway got for its own service account. **Connected** on **Providers** shows only that the principal is valid. Send a request to an OpenAI model to test the exchange.

## How it works

- **Identity source.** A file holding an identity token, such as a projected Kubernetes service account token. You declare each one in `TOKEDEX_IDENTITY_SOURCES`, bound to one credential name.
- **Principal.** The ids the provider gave you, and the name of the identity source to use. A credential admin saves it under the provider’s workload identity credential name. It holds no secret.
- **Exchange.** When a request needs the provider, the gateway exchanges the source's token at the provider's own token endpoint, and uses the credentials it gets back to authorise the request.

Each provider has a fixed token endpoint or a regional endpoint chosen by the gateway. A principal names a source, never a file, so only you choose which files the gateway reads.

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

## Set up Amazon Bedrock

The token audience must match the IAM identity provider and the role’s trust policy. This example uses `sts.amazonaws.com`.

1. Register the workload’s OpenID Connect issuer as an IAM identity provider with the matching audience.
2. In the IAM role’s trust policy, allow that issuer to use `sts:AssumeRoleWithWebIdentity`. Restrict `aud` to that audience and `sub` to the gateway workload’s exact subject.
3. Grant the role access only to the models and operations you use. Include the default project for Bedrock Runtime Responses and `bedrock-mantle:CreateInference` for Mantle.
4. Provide the [local token file](#local-example-with-amazon-bedrock) on each host or, with Helm, merge these values to project a token into each Pod.

```yaml
extraVolumes:
  - name: bedrock-identity
    projected:
      sources:
        - serviceAccountToken:
            path: token
            audience: sts.amazonaws.com
            expirationSeconds: 3600
extraVolumeMounts:
  - name: bedrock-identity
    mountPath: /var/run/secrets/tokedex/bedrock
    readOnly: true
extraEnv:
  - name: TOKEDEX_IDENTITY_SOURCES
    value: '{"bedrock":{"file":"/var/run/secrets/tokedex/bedrock/token","binding":"AWS_BEDROCK_WORKLOAD_IDENTITY"}}'
```

Once every replica has the source, save `AWS_BEDROCK_REGION` and the [Bedrock principal](/gateway/provider-credentials#amazon-bedrock). The gateway sends the token to AWS Security Token Service (STS) in that region and signs each request with the temporary key pair and session token. It can exchange the same projected token again before the session expires.

Use a public AWS region. On EKS you can point the source at the token file projected for IAM roles for service accounts (IRSA). The gateway reads only the declared file and principal. It skips AWS environment credentials, metadata services and EKS Pod Identity.

## Set up Google Vertex AI

Use a private file containing a short-lived OIDC token from an issuer your Google Cloud workload identity pool trusts. The gateway reads only the declared file. It does not use the GKE metadata server or Application Default Credentials.

1. Configure the pool’s OIDC provider for the issuer and its signing keys. Map `google.subject` to `assertion.sub` and restrict access to the gateway workload’s subject.
2. For direct federation, grant that subject access to the inference project, for example with `roles/aiplatform.user`. For impersonation, grant the inference role to the Google service account and grant the subject `roles/iam.workloadIdentityUser` on that account.
3. Have the issuer or its agent renew the file before expiry. Use an audience the OIDC provider accepts. With [default allowed audiences](https://cloud.google.com/iam/docs/reference/rest/v1/projects.locations.workloadIdentityPools.providers#Oidc), use the provider name with or without the `https:` prefix.

### Local example with Google Vertex AI

Start the matching installed gateway executable directly. The `tdx gateway run` shortcuts omit `TOKEDEX_IDENTITY_SOURCES`. If you already use other sources, add `vertex` to the same JSON object.

```bash
export TOKEDEX_IDENTITY_SOURCES='{"vertex":{"file":"/run/tokedex/vertex/token","binding":"VERTEX_WORKLOAD_IDENTITY"}}'
tokedex-gateway --local
```

Once every replica has the source, save this principal as `principal.json`. Replace the pool’s project number and IDs. The pool can belong to a different project from the one you use for inference.

```json
{"projectNumber":"123456789012","poolId":"gateway-pool","providerId":"cluster-oidc","source":"vertex"}
```

The gateway builds the [Security Token Service](https://cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token) audience `//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/gateway-pool/providers/cluster-oidc`. The projected token below uses the HTTPS form. If you configure custom allowed audiences, change only the projected token's audience.

For impersonation, add `"serviceAccountEmail":"gateway@example-project.iam.gserviceaccount.com"` to the principal. The gateway uses the federated token only to [request a service account token](https://cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken). If IAM refuses, check the account email and the subject's role on the account. The gateway never substitutes the federated token or `VERTEX_SERVICE_ACCOUNT_JSON`.

All Vertex AI routes in the shipped catalogue use the global endpoint. Set only `VERTEX_PROJECT` alongside the principal. Adding `VERTEX_LOCATION` makes the gateway reject the entire write. Use that setting only if your catalogue already defines a regional route and exposes `VERTEX_LOCATION`.

In another terminal, use an authenticated `tdx` profile for this gateway. Replace `fixture-project` with the inference project ID. For [`--value-file`](/cli/reference/providers#tdx-providers-keys-set), keep `principal.json` in a private directory you own (mode `0700`). Use a regular file you own (mode `0600`). The CLI refuses links and unsafe writable parent directories.

```bash
chmod 600 principal.json
tdx providers keys set --name VERTEX_WORKLOAD_IDENTITY --value-file principal.json --setting VERTEX_PROJECT=fixture-project
```

**Connected** confirms the principal and source binding. Send a request to a Vertex AI model to verify the exchange and inference permissions. Without a principal, the gateway uses the configured service-account key. While the principal is set, a missing token or a refused exchange never falls back to that key.

The gateway refreshes the bearer before expiry, even when the file has not rotated. Before downgrading, remove the principal and deliberately restore the key or leave Vertex AI unavailable. An older replica can use a leftover key.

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
  - name: vertex-identity
    projected:
      sources:
        - serviceAccountToken:
            path: token
            audience: https://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/gateway-pool/providers/cluster-oidc
            expirationSeconds: 3600
extraVolumeMounts:
  - name: openai-identity
    mountPath: /var/run/secrets/tokedex/openai
    readOnly: true
  - name: anthropic-identity
    mountPath: /var/run/secrets/tokedex/anthropic
    readOnly: true
  - name: vertex-identity
    mountPath: /var/run/secrets/tokedex/vertex
    readOnly: true
extraEnv:
  - name: TOKEDEX_IDENTITY_SOURCES
    value: '{"openai":{"file":"/var/run/secrets/tokedex/openai/token","binding":"OPENAI_WORKLOAD_IDENTITY"},"anthropic":{"file":"/var/run/secrets/tokedex/anthropic/token","binding":"ANTHROPIC_WORKLOAD_IDENTITY"},"vertex":{"file":"/var/run/secrets/tokedex/vertex/token","binding":"VERTEX_WORKLOAD_IDENTITY"}}'
```

`TOKEDEX_IDENTITY_SOURCES` is one JSON object. Each key is a source name of lowercase letters, digits, dots, dashes or underscores. Each value has exactly an absolute `file` path and the `binding` whose principal may name the source. The gateway refuses to start when the value is malformed, and says what is wrong.

## Anthropic tokens and restarts

The gateway never sends again an identity token Anthropic accepted, and waits for the source to rotate.

A restarted gateway does not know which token it last sent. Until the token rotates, Anthropic refuses its exchanges, and Anthropic's models fail over to another provider or fail. Kubernetes rotates a projected token at 80% of `expirationSeconds`, so keep Anthropic's at 600 seconds, the shortest Kubernetes allows: a restart then costs Anthropic calls for at most about eight minutes.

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
| Gateway log | `… credential exchange failed: network` or `timeout` | The gateway cannot reach the provider's token endpoint: check egress from the gateway |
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

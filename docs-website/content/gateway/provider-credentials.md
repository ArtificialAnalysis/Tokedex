---
title: Provider credentials
description: Save the API keys the gateway uses to call each provider, supply them through the environment instead, check which are set, replace one and keep them safe.
interfaces: [dashboard, http]
---

# Provider credentials

Save each provider's API key on the gateway once, and every workspace can call that provider's models with the API keys you issue.

:::when interface=dashboard

1. Open **Providers** and choose **+ Add key**, or **Add key** on the provider's row.
2. Under **Provider**, select the provider. Choose a **Configuration method** when the provider offers a choice.
3. Enter the credential and any required settings, then choose **Save key**.

The provider's row reads **Stored in the gateway** and, for the selected workspace, **Connected**.

![The Providers page with OpenAI, Anthropic and Google connected](/images/dashboard/providers.png)

You need: an organisation Owner or Admin account, and an API key from the provider.

:::

:::when interface=http

The path names the credential. `jq` reads the provider key from the environment, and curl reads the admin header from a pipe. This keeps both keys out of process arguments.

```bash
jq -n '{ value: env.OPENAI_API_KEY }' \
  | curl -sS -X PUT "$TOKEDEX_URL/control/keys/OPENAI_API_KEY" \
      -H @<(printf 'Authorization: Bearer %s\n' "$TOKEDEX_ADMIN_KEY") \
      -H "Content-Type: application/json" \
      --data-binary @-
```

```json
{"name":"OPENAI_API_KEY","set":true}
```

You need: Bash, curl, [jq](https://jqlang.org), an exported `OPENAI_API_KEY`, an admin key with the `credential-admin` or `admin` preset in `TOKEDEX_ADMIN_KEY`, and `export TOKEDEX_URL='http://127.0.0.1:4000'`.

:::

The replica that saves a key uses it at once. Other replicas pick it up by polling the shared configuration. Saving a key needs no restart.

## Credential names

:::when interface=dashboard

The **Env-var name** column on **Providers** names each provider's credentials and settings, such as `GEMINI_API_KEY` for Google. Providers that share a key share a row. Public settings such as a region show their values in the table.

:::

:::when interface=http

`GET /control/keys` lists provider bindings and their sources. A public setting includes its `setting.label` and `setting.value`. The response hides credential values. This example shows three entries with `providerInfo`, `configuration` and `fieldOnly` omitted.

```bash
curl -sS "$TOKEDEX_URL/control/keys" \
  -H @<(printf 'Authorization: Bearer %s\n' "$TOKEDEX_ADMIN_KEY")
```

```json
[
  { "name": "ANTHROPIC_API_KEY", "source": "unset", "providers": ["anthropic"], "kind": "key" },
  { "name": "AWS_BEDROCK_REGION", "source": "unset", "providers": ["amazon-bedrock"], "kind": "slot" },
  { "name": "OPENAI_API_KEY", "source": "store", "providers": ["openai"], "kind": "key" }
]
```

`kind` says what each entry holds. Companions and settings are listed before they are set, so the list names every value you can supply.

| `kind` | Holds |
| --- | --- |
| `key` | A provider's key |
| `companion` | A value the key needs beside it, such as `AWS_BEDROCK_ACCESS_KEY_ID` |
| `bearer-token` | Bedrock's API key |
| `slot` | A setting, such as a region |

:::

## Check which providers are connected

:::when interface=dashboard

Connected providers come first. Each binding reads **Stored in the gateway**, **From the environment** or **Not configured**. The selected workspace's column reads **Connected**, **Not configured** or **Turned off in Default**, with how many of the provider's models its keys can call.

Other roles see each provider and whether it is connected in the selected workspace, without credential names.

:::

:::when interface=http

Each entry's `source` is `store` (saved on the gateway), `environment` (read from the gateway's environment) or `unset` (no key, so its models cannot be called).

:::

Credentials are shared by every workspace. To turn a provider off in some workspaces, see [Model access and limits](/gateway/model-access-and-limits).

## Supply a key through the environment

Prefer saving keys on the gateway: a saved key needs no restart and is backed up, encrypted, with the gateway's state. Use the environment when your own secret store must hold the key.

Set the variable named for the credential, such as `OPENAI_API_KEY`, in the gateway's environment and restart the gateway. Google's key is also read from `GOOGLE_AI_API_KEY`.

A key saved on the gateway wins over the environment variable of the same name, so keep each credential in one place: a changed variable has no effect while a saved key exists. To use the environment value, remove the saved key.

## Use workload identity in place of a key

On a gateway set up for [workload identity](/gateway/workload-identity), Amazon Bedrock, OpenAI, Anthropic and Google Vertex AI take a principal in place of a stored key. Enter the ids from the provider's console and the name of an identity source. The gateway then gets short-lived credentials for its requests, and stores no provider key.

| Provider | Credential name | Principal |
|---|---|---|
| OpenAI | `OPENAI_WORKLOAD_IDENTITY` | `{"identityProviderId":"…","serviceAccountId":"…","source":"…"}`, with an optional `clientId` |
| Amazon Bedrock | `AWS_BEDROCK_WORKLOAD_IDENTITY` | `{"roleArn":"arn:aws:iam::000000000000:role/example","source":"bedrock"}`, with an optional `roleSessionName` |
| Anthropic | `ANTHROPIC_WORKLOAD_IDENTITY` | `{"organizationId":"…","federationRuleId":"…","source":"…"}`, with an optional `serviceAccountId` and `workspaceId` |
| Google Vertex AI | `VERTEX_WORKLOAD_IDENTITY` | `{"projectNumber":"123456789012","poolId":"gateway-pool","providerId":"cluster-oidc","source":"vertex"}`, with an optional `serviceAccountEmail` |

Ask the operator for the `source` name. The gateway refuses a principal whose source is not bound to that credential name, or that has a field it does not read, and says which.

:::when interface=dashboard

1. Open **Providers** and choose **+ Add key**.
2. Under **Provider**, select your provider, and choose **Workload identity** as the **Configuration method**.
3. Paste the principal into **Principal JSON**. Fill in any provider settings, such as the region for Amazon Bedrock or the project ID in **Project** for Vertex AI. Choose **Save key**.

:::

:::when interface=http

`jq` turns the principal file into the request body.

```bash
jq -c '{ value: tojson }' principal.json \
  | curl -sS -X PUT "$TOKEDEX_URL/control/keys/OPENAI_WORKLOAD_IDENTITY" \
      -H @<(printf 'Authorization: Bearer %s\n' "$TOKEDEX_ADMIN_KEY") \
      -H "Content-Type: application/json" \
      --data-binary @-
```

```json
{"name":"OPENAI_WORKLOAD_IDENTITY","set":true}
```

:::

With the CLI, run `chmod 600 principal.json` first, because `tdx` refuses a file that is not owner-only, then `tdx providers keys set --name OPENAI_WORKLOAD_IDENTITY --value-file principal.json`. `tdx providers keys list` then lists the credential with `"source": "store"`, and a `warning` on any row to fix.

**Connected** on **Providers** shows only that the principal is valid and names a bound source. To check that the provider accepts the token, send a request to one of the provider's models.

A principal wins over the provider's API key from the moment it is saved: the gateway ignores the key, and a principal that fails never falls back to it. The key's row on **Providers** gets a warning icon whose tip says `Not used: OPENAI_WORKLOAD_IDENTITY is set and takes precedence. Remove this key.` Once a request succeeds with the principal, remove the key.

## Provider settings

Some providers need a setting beside their key, such as the account or region the key belongs to. Save both together; the **Add key** form asks for both.

| Provider | Credential | Setting |
| --- | --- | --- |
| Amazon Bedrock | `AWS_BEDROCK_WORKLOAD_IDENTITY`, `AWS_BEDROCK_API_KEY` or a key pair (below) | `AWS_BEDROCK_REGION` |
| Azure | `AZURE_API_KEY` | `AZURE_RESOURCE_NAME` |
| Cloudflare Workers AI | `CLOUDFLARE_WORKERS_AI_API_KEY` | `CLOUDFLARE_WORKERS_AI_ACCOUNT_ID` |
| Databricks | `DATABRICKS_API_KEY` | `DATABRICKS_WORKSPACE` |
| Google Vertex AI | `VERTEX_WORKLOAD_IDENTITY` or `VERTEX_SERVICE_ACCOUNT_JSON` | `VERTEX_PROJECT` |

A credential holds no whitespace. A service-account key or workload identity principal can contain whitespace inside its JSON object. With the CLI, save a downloaded service-account key from its file, which must be readable by you only (mode `600`):

```bash
chmod 600 service-account.json
tdx providers keys set --name VERTEX_SERVICE_ACCOUNT_JSON \
  --value-file service-account.json --setting VERTEX_PROJECT=<project-id>
```

For Kimi K3.1 Pro on Databricks, set `DATABRICKS_WORKSPACE` to the AWS workspace name before `.cloud.databricks.com`. Check [Unity Gateway availability](https://docs.databricks.com/aws/en/unity-gateway/model-region-availability) for your region. In `us-east-1`, use `moonshotai/kimi-k3.1-pro` for regular service and `moonshotai/kimi-k3.1-pro-highspeed` for Fast. The gateway keeps the two tiers separate during fallback.

## Amazon Bedrock

Supply `AWS_BEDROCK_REGION` with any of the three methods.

For `moonshotai/kimi-k3.1-pro-highspeed`, use a key pair for signed requests to Bedrock Runtime. Check that your region supports the [global inference profile](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-moonshot-ai-kimi-k3-1-highspeed.html). The profile can route requests outside your region.

For `z-ai/glm-5.4`, check that your account can use the [global inference profile for GLM-5.4](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-zai-glm-5-4.html) from your region. Use a key pair for signed requests to Bedrock Runtime. AWS limits this model to eligible customers. If you lack access, add credentials for another provider of the model.

- **Workload identity** uses `AWS_BEDROCK_WORKLOAD_IDENTITY`. Replace the example role ARN above with your own. The optional `roleSessionName` defaults to `tokedex`. [Provide a token file](/gateway/workload-identity#set-up-amazon-bedrock) on every replica before saving the principal.
- **Key pair:** `AWS_BEDROCK_ACCESS_KEY_ID` and `AWS_BEDROCK_SECRET_ACCESS_KEY`, plus `AWS_BEDROCK_SESSION_TOKEN` for temporary credentials. The gateway signs each request with them.
- **Bedrock API key:** `AWS_BEDROCK_API_KEY`. AWS gives a new API key as `AWS_BEARER_TOKEN_BEDROCK`; paste that value under `AWS_BEDROCK_API_KEY`.

Set `AWS_BEDROCK_REGION` to the region of the key. With the CLI, save it in the same command as the API key. This example reads the credential from `AWS_BEARER_TOKEN_BEDROCK` in your shell.

```bash
tdx providers keys set --name AWS_BEDROCK_API_KEY \
  --value-env AWS_BEARER_TOKEN_BEDROCK --setting AWS_BEDROCK_REGION=us-west-2
```

A saved principal takes precedence even when the exchange fails. **Providers** marks each configured access key ID, secret access key, session token and API key as **Not used**. To switch back, restore the key credentials first and then remove the principal from both the store and the environment.

Without a principal, when both halves of the key pair are set, the gateway signs with them, even if the API key is set too. When the pair is incomplete, it sends the API key. If a stored half of the pair can't be read, the request fails rather than falling back to the API key, which may belong to another AWS account or role.

The gateway never reads `AWS_BEARER_TOKEN_BEDROCK` or the other `AWS_*` names that AWS tools read, so a key meant for those tools never reaches Bedrock through the gateway.

## Replace or remove a key

1. Create a new key at the provider.
2. Save it under the same credential name, as above.
3. If you run several replicas, wait for each to pick up the new key from the shared configuration.
4. Send a small request through each replica to check the provider connection. If the provider reports usage by key, confirm that it reports those requests under the new key. These requests can incur charges.
5. Revoke the old key at the provider.

Your API keys keep working throughout, so replace a provider key as soon as it may have leaked. For a key that comes from the environment, change the variable and restart the gateway instead.

:::when interface=dashboard

To remove a saved key, choose **Remove** on its row. The provider's models stop unless the environment holds the same variable.

:::

:::when interface=http

To remove a saved key, send `DELETE` to the same path. The gateway answers `{"removed":"OPENAI_API_KEY"}`. The provider's models stop unless the environment holds the same variable.

:::

## Give one provider several keys

Add a pool for a backup key or for workspaces with keys of their own. See the continuation and Batch rules below.

Set `TOKEDEX_PROVIDER_KEY_POOLS_FILE` to a file that lists them, or, for a gateway started from a configuration file with `--config`, put the same object under `providerKeyPools` in that file. The file names environment variables, never keys.

```yaml
slots:
  - slot: OPENAI_API_KEY
    strategy: fill-first
    entries:
      - id: primary
        label: Primary
        enabled: true
        availability: global
        healthGeneration: 0
        secret:
          environment: OPENAI_KEY_PRIMARY
      - id: backup
        label: Backup
        enabled: true
        availability: global
        healthGeneration: 0
        secret:
          environment: OPENAI_KEY_BACKUP
workspaces:
  - id: ws_default
```

| Field | Meaning |
| --- | --- |
| `strategy` | `fill-first`, the default, uses the entries in order. `rotate` starts one entry later for each request. |
| `id` | A stable name for the entry. Never reuse one. |
| `availability` | `global`, or a list of workspace IDs that may use the entry. |
| `healthGeneration` | Raise it when you replace an entry's key or enable the entry again. |
| `tags` | Optional labels. They do not affect which key is used, and no report shows them. |
| `workspaces` | Every workspace whose requests may use the pool, by ID. `ws_default` is the Default workspace's ID; a workspace's name is not its ID. `providerKeyFallback: global` lets a workspace with entries of its own also use the global ones. |

Start with `fill-first` to use the first eligible key and skip keys that are cooling down. After a retryable credential failure, the gateway can try another key in the same request if the model and API have another attempt available. A later request can use the backup while the first key cools. Choose `rotate` to spread requests across equal keys.

Set every named variable, then restart the gateway after each edit. The gateway refuses to start on an unknown field in the pool file, a named variable that is not set, or a variable name that starts with `TOKEDEX_` or `AA_ROUTER_`. Each request's log line and exported trace name the entries it tried.

A request from a workspace that the pool file does not list is refused with `403` for that provider. While a pool exists, the gateway ignores the key saved for that credential, and with any global entry, its environment variable too. It says so once at startup.

A credential with more than one key, counting disabled entries and the environment variable, cannot run Batch jobs or use named fallback. [Provider-hosted custom models](/gateway/custom-models#serve-one-model-id-through-several-providers) can continue a stored conversation on the credential that served it. Catalogue models require a single credential for stored conversations. A credential tied to a provider account takes exactly one global entry.

## Stored key encryption

The gateway encrypts each saved key and never shows it again. The encryption key is the file `credential-kek.json`, in `kek/` on the Helm chart's volume claim and in `~/.tokedex/auth/` for a local gateway, or a key in AWS KMS.

In production, keep the encryption key in AWS KMS, or back the file up with the gateway's state but apart from the database backups, so one stolen backup cannot open stored keys. Without the file, a restored gateway cannot read its stored keys and you enter them again. Keys that come only from the environment are not in that backup, so keep them in your own secret store. See [Backup and restore](/gateway/backup-restore).

Next: [Routers and fallback](/gateway/router), [Your own model server](/gateway/custom-models) or [API keys](/gateway/api-keys).

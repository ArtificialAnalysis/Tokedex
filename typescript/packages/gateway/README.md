# Tokedex gateway

The TypeScript Node gateway, Docker gateway, managed Worker and SDK `Router` serve reviewed compiled authority through the engine's shared `serveCompiled` session. `new Router()` serves the installed catalogue in process: each call names a model ID, `router.models.list()` returns per-dialect discovery rows, and `customModels` adds an OpenAI-compatible endpoint under an ID you choose. Core's caller-routed `createRouter({ routes })`, which the SDK re-exports, serves routes you supply. Python and Rust integrations use the SDKs.

Docker Compose is the recommended default. From the repository root, run the following command.

```sh
docker compose up --build
```

The gateway saves its master key at `/home/node/.tokedex/master-key` in the Docker state volume and prints it in the startup logs unless `CI` is set. For a detached start, add `-d` and read the key with `docker compose logs gateway`.

To run directly with Node, use a supported Node.js version and npm from the repository root.

```sh
npm install && npm start
```

The repository also supports pnpm, which it uses internally.

```sh
pnpm install && pnpm start
```

Both package managers build and start the same gateway. Run `npm start` or `pnpm start` again for subsequent starts. Node quick start saves the master key at `~/.tokedex/master-key` and reuses it on later starts. It prints the key in an interactive terminal outside CI and copies it when a clipboard tool is available. Node gateway state lives in `~/.tokedex`.

Open `http://127.0.0.1:4000`, sign in with the master key and connect a provider in the dashboard.

Set `TOKEDEX_MASTER_KEY` in your client shell to the master key from the startup notice or saved `master-key` file; quick start does not export it. In store mode, this key opens the dashboard and control plane. Mint an API key (`tokedex_ik_…`) for `/v1`; the response returns its secret once in `token`:

```sh
export TOKEDEX_API_KEY="$(curl -s http://127.0.0.1:4000/control/v1/inference-keys \
  -H "Authorization: Bearer $TOKEDEX_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"quickstart","allowedModels":null}' \
  | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"

curl http://127.0.0.1:4000/v1/models -H "Authorization: Bearer $TOKEDEX_API_KEY"
curl http://127.0.0.1:4000/v1/responses \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"aa/cheapest","input":"Hello"}'
```

`"allowedModels": null` permits every reviewed model the key's workspace allows; supply a list of model ids to narrow its scope. A custom model needs its own step: an API key reaches it only when its list names it. You can also create an API key under **Workspaces** in the dashboard.

Use a public model id returned by discovery. Credentials and per-dialect admission determine availability. The ranked routes are `aa/cheapest`, `aa/fastest`, and `aa/most-intelligent`. A real inference request may incur provider charges.

## Installing a release artifact

The staged release artifact is installable by a standalone consumer, including its bundled runtime and dashboard. From `typescript/`, create it with the isolated packaging command:

```sh
corepack pnpm --filter @tokedex/gateway run package:tarball -- --pack-destination "$PWD/artifacts"
```

Direct workspace pack/publish is intentionally refused. Registry publication remains deferred.

## Declarative configuration

The declarative file is YAML or JSON with `schemaVersion: compiled-gateway-config.v2`. It records server authentication, optional API-key (`tokedex_vk_…`) verifiers under `virtualKeys` and sparse `aliases` intent. It derives authority from the installed reviewed catalogue; it cannot supply executable adapters or provider secrets. The `customModels` field is refused: custom endpoints require qualification through the control plane in store mode.

```yaml
schemaVersion: compiled-gateway-config.v2
server:
  port: 4000
  masterKeyVerifier: "<verifier generated under your verifier root>"
```

Generate the verifier using the gateway's `computeMasterKeyVerifier` with the same verifier root used when serving. The placeholder above must be replaced. Keep the plaintext master key outside the file.

```sh
tokedex-gateway --config ./gateway.yaml
```

Declarative serving has no mutable control plane or dashboard and cannot activate custom endpoints; it binds all interfaces and keeps health/continuations in memory. Restrict network access appropriately. Store mode binds loopback and persists operator intent in `~/.tokedex/config.json`; Docker binds `0.0.0.0` inside the container.

The stored gateway config contains server settings, API keys (`tokedex_vk_…`, under `virtualKeys`) and upstream-error policy. Compiled authoring and `admin-configuration.v2` carry model authority separately. Removed routing fields are not a migration format.

## Administration

Store mode exposes the dashboard and control plane with user management. Public inference takes API keys (`tokedex_ik_…`). Management takes the master key, a signed-in person's session or an admin key within its grants. Declarative `--config` mode accepts the master key and the file's API keys (`tokedex_vk_…`) for inference. Keep the management listener local or behind the intended trusted network boundary.

- `/control/status` reports compiled DeploymentGroups, ModelGroups and credential names, without secret values.
- `/v1/compiled/groups` exposes management-safe compiled inventory.
- `/control/compiled/*` manages admitted models, per-dialect addresses and ModelGroups.
- `/control/keys` manages sealed provider credentials; `/control/v1/inference-keys` mints, rotates and revokes API keys (`tokedex_ik_…`).

```sh
tokedex-gateway keys list
tokedex-gateway addresses list
tokedex-gateway model-groups list
tokedex-gateway catalogue --help
```

If startup asks for catalogue approval, inference and administration are unavailable until recovery completes.

1. Check catalogue status (read-only).

   ```sh
   tokedex-gateway catalogue status --json
   ```

2. Preview the change (read-only).

   ```sh
   tokedex-gateway catalogue preview
   ```

3. Choose how to recover.

   - **Apply if preview succeeds and you accept the change (writes catalogue state).** Review the proposed catalogue, router plan and entries the upgrade will disable. Stop the gateway before running the write command. Replace `<reviewDigest>` with the exact value from preview.

     ```sh
     tokedex-gateway catalogue apply --acknowledge '<reviewDigest>'
     ```

   - **Rebuild if preview fails or you decline the reviewed change (writes catalogue state).** Stop the gateway before running the write command. Copy the full rebuild command from the startup log or from the status JSON's `data.status.message`. It already contains the SHA-256 of the stored catalogue bytes, labelled **File digest for rebuild** in Details. The catalogue revision is listed separately.

     ```sh
     tokedex-gateway catalogue rebuild --acknowledge '<stored-catalogue-digest>'
     ```

     Rebuild keeps operator settings, keys and users. It backs up the old catalogue and its reports, then replaces the old catalogue routing, detached plan and catalogue overrides with the installed catalogue. Saved operator overrides stay in the operator store. If rebuild fails, stop and keep the status JSON and masked error for support. Remove credentials before sharing them.

4. Start the gateway again with `tokedex-gateway`.

Catalogue preview and apply operations use the guarded administration lifecycle. Credential bindings, verifiers and custody roots have a separate preservation contract. Declarative `--config` serving is read-only and does not install management routes.

## Embedding

Use `createCompiledConfigGateway` from `@tokedex/gateway/compiled/node` to build a `fetch` handler from trusted declarative configuration and the installed catalogue. The [embedding guide](../../../docs/embedding-gateway.md) runs it in a parent Hono app. To supply your own compiled authority, bindings, ports and authentication, use `createCompiledGatewayApp` or `startCompiledNodeGateway`.

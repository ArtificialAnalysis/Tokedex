# Gateway Dashboard Guidelines

The gateway's web dashboard: a Next.js pages-router app in `frontend/`, built as a static export (`output: 'export'`, no Next server ships), which the gateway serves itself. `src/` is pure TypeScript compiled by `tsc` into `dist/`: the request builders (`src/client.ts`, no DOM and no fetch), the parsers and wire shapes the pages use, the manual's inventory (`src/documentation.ts`), and the Hono app the gateway mounts (`src/serve.ts`, exact paths and no fallback route). `src/runtime.ts` loads the export from `dist/assets/`, or serves a fallback page when it is missing.

## Build

From `typescript/`, `pnpm build:gateway-dashboard` runs `scripts/build.mjs`:
1. `tsc` over `src/`;
2. `scripts/build-documentation.mjs`, which renders the manual;
3. `next build`;
4. `scripts/write-assets.mjs`, which copies `frontend/out/` to `dist/assets/` and writes its manifest.

`pnpm build:refs` compiles only `src/`, enough for the gateway's types and the DTOs but not for anything that serves pages. The gateway's own build copies `dist/assets/` and fails without it.

- **Reuse.** The build skips work only when a fingerprint of every input (sources, scripts, manifests, the lockfile, the docs-site modules and manual pages it reads, the Node version and the build-relevant environment variables) and of every output byte matches `dist/.dashboard-build.json`; it then prints that the inputs and outputs are unchanged. A new kind of input must be added to the fingerprint.
- **The manual.** `src/documentation.ts` lists the docs-site pages embedded at `/docs/`: every `docs-website/content/gateway/` page except its index, plus `docs/embedding-gateway.md`. `build-documentation.mjs` renders them with the docs site's view syntax into `frontend/generated/documentation.json` and a search index. The build fails on markup outside its allowlist, a duplicate heading id, bad view markup, or a link or anchor that doesn't resolve. Every `DocumentationLink` and `docs: { slug, anchor }` in the frontend must name a bundled article and a heading that exists (`scripts/build-documentation.test.mjs`).
- **New page.** Add its route to the list in `scripts/write-assets.mjs` and its browser title to `src/asset-imports.test.ts`; the build refuses an export that lacks a listed route.

## Frontend Rules

- **Talking to the gateway.** The shell probes `GET /auth/v1/config`. With user management on, the dashboard uses a cookie session and sends `X-TOKEDEX-CSRF` on every non-GET request. Without it, the master key is kept in `sessionStorage` and sent as a bearer token; it is never part of the served assets. A 403 with `reauthentication_required` asks for step-up. Requests are built as `RequestSpec`s in `src/client.ts`. A session-only request is never offered as "Copy as curl".
- **Wire shapes.** `src/user-management/shared-dto.ts` holds the dashboard's view of the gateway's replies: types only, reading only the fields it uses, and tolerating additive fields. The gateway imports these vocabularies from this package, never the reverse. `src/user-management/recorded-replies.json` records real gateway replies, and a gateway test fails when one drifts.
- **Roles.** Navigation entries declare what they require (`FOUNDATION_NAV` and `navFor` in `src/user-management/shared.ts`); pages gate actions with the helpers in `frontend/components/user-management/features.tsx` and `scope-guard.tsx`. A solo install never shows `SOLO_BANNED_WORDS` (role, approve, queue, SSO, scope, policy, membership), and the browser harness scans every reachable page for them.
- **CSP.** With user management on, the gateway serves the export under `script-src 'self'; style-src 'self'` with no `'unsafe-inline'`. No `style={…}` or `dangerouslySetInnerHTML` in components, and no inline script or style in the export; `src/export-csp.test.ts` scans both.
- **Theme contrast.** `src/design-system.test.ts` checks `frontend/styles.css` against contrast floors of 4.5:1 for text and 3:1 for status marks.
- **Generated.** `src/example-models.generated.ts` comes from `pnpm export:docs-data`. The conformance vectors are typed against this package's DTOs, so `pnpm export:conformance` may move them too.

## Tests

From `typescript/`, after `pnpm build:refs`:

```sh
pnpm exec vitest run --project @tokedex/gateway-dashboard [file] [-t '<name regex>']
```

Vitest covers `src/**/*.test.ts`, `frontend/**/*.test.tsx` (rendered with `renderToStaticMarkup`, with no DOM environment) and `scripts/*.test.mjs`.

The browser suites are Playwright Test and need the full build:

```sh
pnpm build:gateway-dashboard && pnpm build:refs
pnpm -C packages/gateway-dashboard exec playwright test --project <suite>
```

- `playwright.config.mjs` lists the nine suites. `test/browser-gateways.setup.mjs` starts one built gateway per suite; each refuses provider calls except for the playground's fake upstream. The `dashboard` suite's cases are independent, so they run on every worker the run has (`--workers <n>`), and each worker starts a gateway of its own (the `gateway` fixture in `test/node-test-context.mjs`). Each suite's file header says what it covers.
- `TOKEDEX_TEST_CHROMIUM` names a Chromium binary, and `TOKEDEX_TEST_SCREENSHOTS` a directory for screenshots, which CI keeps after a failure. The config disables retries. Each action, navigation and expectation is limited to a minute, each test to two and each run to six, inside its CI job's cap, so a stuck test fails with its name.
- CI runs both the Vitest project and the Playwright suites.

Two more suites run with their own setup:
- `pnpm -C packages/gateway-dashboard test:clients` runs the setup the Home panel generates for each coding agent through its real client, one tool turn per API against a loopback provider, and one for a model with no thinking effort: Codex and Claude Code (`CODEX_BIN` and `CLAUDE_BIN`, which must exist), and every other agent with a headless mode at the version `test/agent-clients.pins.json` names, found on `PATH`. Cursor has none, so it is not run. `node scripts/install-agent-clients.mjs --bin-dir <dir>` installs every pinned client; it writes outside the checkout, so run it locally only in a throwaway container. Build the workspace references first. The same suite also runs all eleven clients through the compiled gateway with recorded provider responses. Each client writes and executes a program and returns its fresh UUID. CI installs the clients and runs the suite on every pull request that changes the setups or the suite.
- `TOKEDEX_TEST_GATEWAY_IMAGE=<image> corepack pnpm --filter @tokedex/gateway-dashboard test:operations` exercises the backup and restore recipes against a built gateway image, as CI does. Set `TOKEDEX_TEST_MANUAL=1` as well to select the NGINX HTTPS recipe, which needs Docker with Linux host networking.

Follow the [coding agent policy](../../../AGENTS.md#coding-agent-compatibility) in setup prompts and proofs. Preserve client defaults wherever possible. Show which fidelity policy a setup selects and what it permits. When a change is needed, explain how to keep `strict` or opt into a supported approximation, and identify any features the user gives up. Keep the generated prompt, manual instructions and coding agent guide consistent. Test alternative configurations separately from the ordinary setup. Run `pnpm test:clients` and `pnpm test:client-groups` with the pinned clients and simulated providers. Assert unsupported search as a refusal, keep it visible and verify the outgoing declaration on successful requests.

## Screenshots and Pull Requests

`node packages/gateway-dashboard/scripts/docs-screenshots.mjs`, from `typescript/` after a full build, seeds a disposable gateway with a fake provider and retakes the docs site's `public/images/dashboard/` screenshots. Retake them after a change that shows in them.

A pull request that changes what the dashboard shows needs **Proof** under the template (`.github/pull_request_template.md`):
- a Before/After pair per changed screen, with the same route, viewport, theme and data;
- a video under 30 seconds and 10 MB for a flow.

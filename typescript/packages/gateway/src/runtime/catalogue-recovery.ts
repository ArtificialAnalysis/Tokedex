import { createHash } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { recoveryGuides } from '@tokedex/gateway-dashboard';
import { isLoopbackHostname } from '../access/identity/http-guards.js';
import { CATALOGUE_REVIEW_UNAVAILABLE, CATALOGUE_PREDECESSOR_APPROVAL, CATALOGUE_REBUILD_EFFECT, CATALOGUE_REBUILD_FAILURE, CatalogueOutOfSync, catalogueApprovalSteps, type PendingCatalogueReview } from '../config/split-store.js';
import type { StateStore } from '../config/store.js';
import type { StoreState } from '../config/store-state.js';
import type { MutationCoordinator } from '../control-plane/mutation-coordinator.js';
import type { CatalogueKeyScopes } from '../config/catalogue-key-scopes.js';

// The restricted pages work without dashboard assets or an internet connection.
export const recoveryHash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
export const recoveryStyle = `
*{box-sizing:border-box}
body{font:15px/1.55 system-ui,sans-serif;margin:0 auto;padding:1rem;max-width:53rem;background:#f8f7fb;color:#1c1b26;overflow-wrap:anywhere}
header{font:700 1.3rem Georgia,serif;padding:.5rem 0 1rem;color:#5730b4}
main{padding:clamp(1rem,4vw,2rem);background:white;border:1px solid #ddd9e9;border-top:4px solid #7543d6;border-radius:.65rem}
h1,h2{line-height:1.25}h1{font:700 1.75rem Georgia,serif;margin:0}h2{font-size:1.15rem;margin-top:1.5rem}
label,summary,legend{font-weight:600}label:not([hidden]){display:block;margin:.75rem 0}
input,select,button{font:inherit;padding:.55rem;border:1px solid #797386;border-radius:.4rem;color:inherit;background:white}
input,select{display:block;width:100%;margin-top:.25rem}
button,summary{cursor:pointer}button{margin:.5rem .25rem .5rem 0;padding-inline:1rem}
#approve,button[type=submit]{background:#6637c3;color:white;border-color:#6637c3}button:disabled{opacity:.6;cursor:not-allowed}
details,fieldset{border:1px solid #ddd9e9;border-radius:.5rem;padding:.8rem;margin:.6rem 0;min-width:0}
#conflicts{border:0;padding:0}li{margin:.5rem 0}#message,#stop{color:#942617}
.comparison{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr))}
.comparison section{background:#f7f6fb;padding:.75rem;border-radius:.35rem}.comparison p{margin:.45rem 0}
`;

// Only the fixed installation guides enter the public page. No runtime or store data is embedded.
const guides = recoveryGuides();
const olderStyle = recoveryStyle + `
#actions{display:flex;flex-wrap:wrap;gap:1rem;margin-block:1rem}
#actions section{flex:1 1 17rem;min-width:0}
#actions h2{margin:0 0 .5rem}
#actions button,#steps button{background:#6637c3;color:white;border-color:#6637c3;max-width:100%}
[hidden]{display:none}
pre,textarea{font: .88rem/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;background:#f7f6fb;padding:.75rem;border-radius:.35rem}
textarea{width:100%;min-height:9rem}
ol{padding-left:1.4rem}
#agent-prompt{position:relative}
#preview{display:none;position:absolute;z-index:1;bottom:calc(100% - .5rem);inset-inline:0;margin:0;max-height:min(16rem,32vh);overflow-y:auto;border:1px solid #ddd9e9}
#agent:hover + #preview,#agent:focus + #preview,#preview:hover{display:block}
#agent-prompt:has(details[open]) #preview{display:none}
#status{font-weight:600;color:#5730b4}
`;
const olderScript = `
const guides = ${JSON.stringify(guides).replaceAll('<', '\\u003c')};
const byId = (id) => document.getElementById(id);
const install = byId('installation');
const version = byId('version');
for (const guide of guides) install.add(new Option(guide.label, guide.id));
function render() {
  byId('manual').hidden = true;
  byId('fallback').value = '';
  byId('status').textContent = '';
  const guide = guides.find((entry) => entry.id === install.value);
  byId('selection').hidden = !guide;
  if (!guide) return;
  byId('actions').after(byId('status'), byId('manual'));
  const pin = version.value;
  const valid = /^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)$/.test(pin)
    && pin.split('.').every((part) => Number.isSafeInteger(Number(part)));
  byId('invalid').hidden = !pin || valid;
  const pinned = (text) => valid ? text.replaceAll('X.Y.Z', pin) : text;
  byId('steps').replaceChildren();
  // The first step asks for the release, which this form can supply locally.
  for (const step of guide.steps.slice(valid ? 1 : 0)) {
    const item = document.createElement('li');
    item.textContent = pinned(step.text);
    if (valid && step.command) {
      const command = document.createElement('pre');
      command.textContent = pinned(step.command);
      const button = document.createElement('button');
      button.textContent = step.copyLabel;
      button.addEventListener('click', () => {
        item.append(byId('status'), byId('manual'));
        copy(command);
      });
      item.append(command, button);
    }
    byId('steps').append(item);
  }
  byId('preview').textContent = byId('prompt').textContent = valid ? pinned(guide.confirmedPrompt) : guide.prompt;
}
async function copy(source) {
  const text = source.textContent;
  byId('manual').hidden = true;
  byId('fallback').value = '';
  try {
    await navigator.clipboard.writeText(text);
    if (!source.isConnected || text !== source.textContent) return;
    byId('status').textContent = source.id === 'prompt' ? 'Prompt copied. Nothing was sent.' : 'Command copied.';
  } catch {
    if (!source.isConnected || text !== source.textContent) return;
    byId('status').textContent = 'Copy unavailable. Copy the selected text manually.';
    byId('manual').hidden = false;
    byId('fallback').value = text;
    byId('fallback').focus();
    byId('fallback').select();
  }
}
install.addEventListener('change', () => { version.value = ''; render(); });
version.addEventListener('input', render);
byId('agent').addEventListener('click', () => {
  byId('actions').after(byId('status'), byId('manual'));
  copy(byId('prompt'));
});
render();
`;
const OLDER_RELEASE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Gateway recovery</title><style>${olderStyle}</style></head>
<body><header>Tokedex</header><main><h1>Your catalogue needs a newer gateway</h1>
<p>Use the newer gateway that upgraded this catalogue. Inference and administration are unavailable.</p>
<label>How do you normally start Tokedex?
<select id="installation"><option value="">Select installation</option></select></label>
<noscript>Enable JavaScript for installation commands or use your original launcher with the same settings and storage.</noscript>
<div id="selection" hidden>
<div id="actions">
<section><h2>Do it yourself</h2>
<label>Release that upgraded the catalogue
<input id="version" placeholder="X.Y.Z" autocomplete="off" aria-describedby="invalid"></label>
<p id="invalid" role="alert" hidden>Enter three version numbers separated by dots, without a leading v.</p>
<p>Check your release records for the exact version.</p>
</section>
<section><h2>Ask your agent</h2>
<p>The prompt asks you to confirm the release and give permission before changes. Copying sends nothing.</p>
<div id="agent-prompt"><button id="agent" aria-describedby="preview">Copy prompt for your agent</button>
<pre id="preview" role="tooltip"></pre>
<details><summary>Preview prompt</summary><pre id="prompt"></pre></details></div>
</section></div>
<h2>Recovery steps</h2><ol id="steps"></ol>
<p id="status" role="status"></p>
<label id="manual" hidden>Copy manually<textarea readonly id="fallback"></textarea></label>
</div>
<details><summary>View recovery options</summary><h2>Restore a compatible backup</h2>
<p>If you must use the earlier release, stop all replicas and preserve the current data first.
Restore a complete backup from before the upgrade to a clean location. A catalogue backup alone cannot undo
database migrations. Verify the restored installation before switching traffic.</p></details>
<p>This page cannot change the installation or verify your backups.</p></main><script>${olderScript}</script></body></html>`;

/**
 * Public recovery exposes no stored identities, paths, credentials or administrative mutations. A pending review's
 * digest is shown with the settings that approve it: it names the review, and approving still needs the deployment's settings.
 */
export function createCatalogueRecoveryApp(recovery: CatalogueOutOfSync['recovery'], pending?: Pick<PendingCatalogueReview, 'reviewDigest'>, approval?: Hono, replacedByNewerRelease = false) {
  const diagnosis = recovery === 'approval-required'
    ? CATALOGUE_PREDECESSOR_APPROVAL
    : 'The gateway cannot adopt the stored catalogue automatically.';
  const message = recovery === 'approval-required' && !pending ? [
    CATALOGUE_REVIEW_UNAVAILABLE, 'Inference and administration are unavailable.',
    approval ? 'Sign in as an Owner on localhost to retry the review.' : 'Use a compatible release or restore a complete pre-upgrade backup.',
  ].join(' ') : [
    diagnosis,
    'Inference and administration are unavailable.',
    ...(pending === undefined ? [] : [
      'The startup log lists what changes.',
      `Review digest: ${pending.reviewDigest}.`,
      ...catalogueApprovalSteps(pending.reviewDigest).map((line) => line.trim()),
      ...(approval === undefined ? [] : ['Or open this listener in a browser on localhost (through a port-forward, or on the machine running it), sign in as an Owner and approve it there.']),
      'Or, from the command line:',
    ]),
    'Start with the read-only `catalogue status --json` command for your launcher in the startup log.',
    ...(recovery === 'rebuild' ? [] : [
      'Run `catalogue preview` (read-only). If preview succeeds and you approve the change, stop the gateway and run `catalogue apply --acknowledge <reviewDigest>` with the exact review digest from preview (writes catalogue state).',
    ]),
    ...(recovery === 'review' ? [
      'If preview fails, use the gateway version that wrote this catalogue or restore a backup.',
    ] : recovery === 'approval-required' ? [
      'To decline the change, run the earlier release instead; this gateway changes nothing until you apply.',
    ] : [
      'If you upgraded this gateway, rebuild.',
      'Stop the gateway and use the logged launcher command for `catalogue rebuild --acknowledge <stored-catalogue-digest>` (writes catalogue state). The exact digest is printed in the startup log and comes from the stored catalogue bytes.',
      CATALOGUE_REBUILD_EFFECT,
      CATALOGUE_REBUILD_FAILURE,
    ]),
    'Restart after recovery.',
  ].join(' ');
  const app = new Hono();
  app.get('/healthz', (c) => c.json({ status: 'ok' }));
  app.get('/readyz', (c) => c.json({ status: 'unavailable', unavailable: ['catalogue_recovery_required'],
    message }, 503));
  if (recovery === 'review' && replacedByNewerRelease && approval === undefined) {
    app.get('/', async (c, next) => {
      const acceptsHtml = c.req.header('accept')?.split(',').some((type) => type.trim().toLowerCase() === 'text/html');
      if (c.req.method !== 'GET' || !acceptsHtml || !isLoopbackHostname(new URL(c.req.url).hostname)) return next();
      return c.html(OLDER_RELEASE, 503, {
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; script-src ${recoveryHash(olderScript)}; style-src ${recoveryHash(olderStyle)}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      });
    });
  }
  // An Owner's sign-in and approval of the pending review, and nothing else of the control plane.
  if (approval !== undefined) app.route('/', approval);
  app.all('*', (c) => c.json({ error: { code: 'catalogue_recovery_required', message: 'Inference and administration are unavailable until catalogue recovery. Check gateway startup logs for repair instructions.' } }, 503));
  return app;
}

/** Apply only a prepared known upgrade, through the existing audit policy before any durable write. */
export async function readCatalogueForStartup(store: StateStore, openCoordinator?: () => MutationCoordinator, keyScopes?: () => Promise<CatalogueKeyScopes>): Promise<StoreState | undefined> {
  if (store.readAtStartup === undefined) return store.read();
  return store.readAtStartup(async (upgrade) => {
    if (openCoordinator === undefined) throw new Error('catalogue adoption requires an audited startup coordinator');
    const coordinator = openCoordinator();
    let state: StoreState | undefined;
    try {
      // An unreadable catalogue has no trusted predecessor; reconciliation proves a rebuild only by its exact publication.
      await coordinator.runMutation({ action: 'catalogue.release.apply', source: 'runtime',
        actor: { kind: 'operator', authMethod: 'none' }, resource: { type: 'config', id: upgrade.beforeRevision === undefined ? 'catalogue.rebuild' : 'catalogue.upgrade' },
        changedFields: ['compiledAuthoring', 'adminConfiguration'], candidateRevision: upgrade.candidateRevision,
        ...(upgrade.beforeRevision === undefined ? {} : { beforeRevision: upgrade.beforeRevision }),
        ...(upgrade.planDigest === undefined ? {} : { correlationId: upgrade.planDigest }),
      }, { prepare: () => upgrade, persist: async (prepared) => { state = await prepared.persist(); }, activate: () => {} });
      return state!;
    } finally { await coordinator.close(); }
  }, keyScopes);
}

/**
 * The real boot owner calls this before access stores, provider pools and credential custody. `recover` serves the
 * refusal; when it resolves `restart` (a pending review was approved in recovery) startup reads the store again.
 */
export async function readCatalogueAtBoot(store: StateStore, recover: (port: number, error: CatalogueOutOfSync, masterKeyVerifier: string) => Promise<void | 'restart'>, openCoordinator?: () => MutationCoordinator, keyScopes?: () => Promise<CatalogueKeyScopes>): Promise<StoreState | undefined | null> {
  for (;;) {
    try { return await readCatalogueForStartup(store, openCoordinator, keyScopes); }
    catch (error) {
      if (!(error instanceof CatalogueOutOfSync) || store.readStartupServer === undefined) throw error;
      const { port, masterKeyVerifier } = await store.readStartupServer();
      if (await recover(port, error, masterKeyVerifier) !== 'restart') return null;
    }
  }
}

export interface CatalogueRecoveryListener {
  readonly port: number;
  /** Stop serving and close the backends, as at shutdown. */
  close(): Promise<void>;
  /** Stop serving and release the approval's access runtime, leaving the backends open for startup to continue. */
  closeListener(): Promise<void>;
}

/**
 * The recovery listener: health, readiness and static downgrade guidance. When `approval` is given for a pending review, it adds the
 * dashboard's sign-in and the review's approval for an Owner.
 */
export async function startCatalogueRecoveryServer(port: number, recovery: CatalogueOutOfSync['recovery'], onShutdown: () => Promise<void>,
  options: { readonly host?: string; readonly replacedByNewerRelease?: boolean; readonly pending?: PendingCatalogueReview; readonly approval?: { readonly app: Hono; close(): Promise<void> } } = {}): Promise<CatalogueRecoveryListener> {
  const app = createCatalogueRecoveryApp(recovery, options.pending, options.approval?.app, options.replacedByNewerRelease);
  return new Promise<CatalogueRecoveryListener>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname: options.host ?? '127.0.0.1' }, (info) => {
      server.off('error', reject);
      let closing: Promise<void> | undefined;
      // Once only: a signal during the hand-off to startup closes nothing twice.
      const closeListener = () => closing ??= (async () => {
        process.off('SIGTERM', shutdown);
        process.off('SIGINT', shutdown);
        const closed = new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done()));
        // Idle keep-alive connections would hold the port the gateway is about to serve on.
        (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
        await closed;
        await options.approval?.close();
      })();
      let shuttingDown: Promise<void> | undefined;
      const close = () => shuttingDown ??= (async () => {
        await closeListener();
        await onShutdown();
      })();
      const shutdown = () => { void close(); };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
      resolve({ port: info.port, close, closeListener });
    });
    server.once('error', reject);
  });
}

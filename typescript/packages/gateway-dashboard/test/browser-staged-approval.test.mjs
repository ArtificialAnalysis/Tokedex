// The built CLI stages an identity-provider binding change with the person's
// own access token, and the person applies it on /approve: the code typed
// from the terminal, a confirmation that it is them, one approval. The CLI
// sees it applied, and the binding is there. Its failure cases are the
// gateway's own tests.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from './node-test-context.mjs';
import { createFirstOwner, openPage, signInWithPassword, USER_MANAGEMENT_OWNER as OWNER } from './user-management-harness.mjs';

const cli = fileURLToPath(new URL('../../cli/bin.mjs', import.meta.url));

// The test's own gateway and browser, and the CLI's profile directory.
let base;
let browser;
let profiles;
test.use({ gatewayKind: 'staged-approval' });
test.beforeEach(async ({ gateway, browser: launched }) => {
  base = gateway.base;
  browser = launched;
  await createFirstOwner(gateway, OWNER);
  // A real path: profile custody refuses a directory below a symlink, as macOS's temporary directory is.
  profiles = await realpath(await mkdtemp(join(tmpdir(), 'tokedex-staged-approval-')));
});
test.afterEach(() => rm(profiles, { recursive: true, force: true }));

/** The built CLI as a running process, its own profile directory, no browser opener. */
function tdx(...args) {
  const child = spawn(process.execPath, [cli, ...args, '--host', base, '--json'], {
    env: { PATH: process.env.PATH, HOME: profiles, XDG_CONFIG_HOME: profiles }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const waiters = [];
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    for (const waiter of waiters.splice(0)) waiter();
  });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return {
    done,
    /** The first match of `pattern` on stderr, once the CLI prints it. */
    async printed(pattern) {
      for (;;) {
        const match = pattern.exec(stderr);
        if (match !== null) return match;
        await Promise.race([new Promise((resolve) => waiters.push(resolve)), done.then(({ code }) => { throw new Error(`tdx exited ${code} before printing ${pattern}: ${stderr}`); })]);
      }
    },
  };
}

test('a binding the CLI stages applies once its person types the code on /approve, confirms it is them and approves', async ({ t }) => {
  const page = await openPage(t, browser, base);
  await signInWithPassword(page, base, OWNER.email, OWNER.password);

  // The CLI's token is the person's own, from a browser sign-in.
  const login = tdx('auth', 'login', '--method', 'browser', '--no-browser');
  const [, loginPage, loginCode] = await login.printed(/^Open (\S+)\nEnter this code in the browser: ([A-Z]{4}-[A-Z]{4})$/mu);
  await page.goto(loginPage);
  await page.getByRole('textbox', { name: 'Code from your terminal' }).fill(loginCode);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const signedIn = await login.done;
  assert.equal(signedIn.code, 0, signedIn.stderr);

  const stage = tdx('workspaces', 'idp-bindings', 'add', '--id', 'ws_default', '--provider', 'okta', '--group', 'engineering', '--role', 'developer',
    '--budget', '{"window":"month","limit":"50.00"}', '--no-browser');
  const [, approvePage, code] = await stage.printed(/^Open (\S+)\nEnter this code in the browser: ([A-Z]{4}-[A-Z]{4})$/mu);
  assert.equal(approvePage, `${base}/approve`, 'the page and the code print apart: no code in the address');

  await page.goto(approvePage);
  await page.getByRole('heading', { name: 'Approve a change' }).waitFor();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('textbox', { name: 'Code from your terminal' }).fill(code);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const approve = page.getByRole('button', { name: /^Approve 1 change/u });
  await approve.click();
  const confirm = page.getByRole('dialog', { name: "Confirm it's you" });
  await confirm.getByLabel('Your password').fill(OWNER.password);
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  await page.getByRole('status').filter({ hasText: "You confirmed it's you. Read the change again, then approve it." }).waitFor();
  await approve.click();
  await page.getByRole('status').filter({ hasText: 'Approved and applied.' }).waitFor();

  const staged = await stage.done;
  assert.equal(staged.code, 0, staged.stderr);
  assert.equal(JSON.parse(staged.stdout).data.stagedChange.state, 'applied');

  const shown = await tdx('workspaces', 'show', '--id', 'ws_default').done;
  assert.equal(shown.code, 0, shown.stderr);
  assert.deepEqual(JSON.parse(shown.stdout).data.workspace.idpBindings,
    [{ providerId: 'okta', group: 'engineering', role: 'developer', budget: { window: 'month', limit: '50.00' }, pushed: null }]);
});

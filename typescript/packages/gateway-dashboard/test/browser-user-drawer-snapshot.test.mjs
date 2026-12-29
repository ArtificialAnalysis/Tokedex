// Run with: pnpm exec playwright test browser-user-drawer-snapshot.test.mjs.
import assert from 'node:assert/strict';
import { test } from './node-test-context.mjs';
import { createFirstOwner, masterKeyApi, masterKeySession, openPage } from './user-management-harness.mjs';
import { assertReadOnlyUserDrawer } from './read-only-user-drawer.mjs';
import { settled } from './settled.mjs';

const name = 'Ada Snapshot';

/** Seeds the test's gateway with the person the drawer opens on, and an admin key's session to read them with. */
async function seed(gateway, browser) {
  await createFirstOwner(gateway, { name: 'Test operator', email: 'operator@snapshot.example', password: 'maple thistle canoe whistle' });
  const { control, invited } = await masterKeyApi(gateway);
  const userId = await invited({ name, email: 'ada@snapshot.example', password: 'violet pebble lantern canoe' }, { role: 'admin' });
  const { token } = await control('POST', '/control/v1/management-keys', { name: 'snapshot-reader', preset: 'admin', owner: { kind: 'none', userId: null, workspaceId: null } });
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await masterKeySession(context, gateway.base, token);
    return { userId, cookies: await context.cookies() };
  } finally {
    await context.close();
  }
}

function gate() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function heldDrawer({ t, gateway, browser }, order) {
  const { base } = gateway;
  const { userId, cookies } = await seed(gateway, browser);
  const page = await openPage(t, browser, base);
  await page.context().addCookies(cookies);
  await page.goto(base);
  await page.getByRole('heading', { name: 'Welcome to Tokedex' }).waitFor();
  const me = gate();
  const meEntered = gate();
  const first = gate();
  const firstEntered = gate();
  const second = gate();
  const secondEntered = gate();
  let reads = 0;
  t.after(() => { me.resolve(); first.resolve(); second.resolve(); });
  await page.route('**/control/v1/me', async (route) => {
    const response = await route.fetch();
    assert.equal(response.status(), 200, 'held /me succeeds');
    meEntered.resolve();
    await me.promise;
    await route.fulfill({ response });
  });
  await page.route(`**/control/v1/users/${userId}`, async (route) => {
    const read = ++reads;
    assert.ok(read <= 2, 'only the initial and invalidated detail reads');
    const response = await route.fetch();
    assert.equal(response.status(), 200, `detail ${read} succeeds`);
    if (read === 1) { firstEntered.resolve(); await first.promise; }
    else { secondEntered.resolve(); await second.promise; }
    await route.fulfill({ response });
  });
  await page.goto(`${base}/members/?user=${userId}`);
  await Promise.all([meEntered.promise, firstEntered.promise]);
  if (order === 'detail-first') {
    first.resolve();
    await page.getByRole('dialog', { name, exact: true }).getByRole('tab', { name: 'Profile', exact: true }).waitFor();
    me.resolve();
  } else {
    me.resolve();
    // Hydration is consumed before allowing the old detail response.
    await secondEntered.promise;
    first.resolve();
  }
  await secondEntered.promise;
  if (order === 'me-first') await page.getByRole('dialog', { name: 'User', exact: true }).getByText('Loading…', { exact: true }).waitFor();
  assert.equal(reads, 2);
  console.log('O held', JSON.stringify({ order, reads, status: 200, loading: order === 'me-first' }));
  return { page, release: second.resolve };
}

test('detail-first: the person stays on the page while they are read again', async ({ t, gateway, browser }) => {
  const { page, release } = await heldDrawer({ t, gateway, browser }, 'detail-first');
  // Everything but the second read of them is read.
  await settled(page, 1);
  await assertReadOnlyUserDrawer(page, name, { onSnapshot: (snapshot) => assert.deepEqual(snapshot.map((drawer) => [drawer.identity, drawer.loading]), [[name, false]]) });
  release();
  await settled(page);
  await assertReadOnlyUserDrawer(page, name);
});

test('me-first: a held invalidated detail waits, then succeeds', async ({ t, gateway, browser }) => {
  const { page, release } = await heldDrawer({ t, gateway, browser }, 'me-first');
  let ended = false;
  let terminal;
  const observedLoading = gate();
  const started = performance.now();
  const pending = assertReadOnlyUserDrawer(page, name, { onSnapshot: (snapshot) => {
    console.log('O snapshot', JSON.stringify(snapshot));
    terminal = snapshot;
    if (snapshot.some((drawer) => drawer.identity === 'User' && drawer.loading)) observedLoading.resolve();
  } }).finally(() => { ended = true; });
  // A browser event barrier, not elapsed time: the assertion has observed loading.
  await observedLoading.promise;
  // Complete a browser round trip and the Node microtask queue before checking settlement.
  await page.evaluate(() => document.querySelector('.drawer')?.getAttribute('role'));
  assert.equal(ended, false, 'assertion remains pending while detail is held');
  release();
  await pending;
  assert.deepEqual(terminal, [{ named: true, identity: name, loading: false, tabs: ['Profile', 'Access', 'Budget', 'Sessions', 'Identities'], save: 0, danger: false }]);
  console.log('O recovered', JSON.stringify({ order: 'me-first', ms: performance.now() - started }));
});

for (const mutation of ['role-removed', 'hidden-ancestor', 'aria-hidden-ancestor', 'display-none-ancestor', 'visibility-hidden', 'duplicate']) {
  test(`collection boundary observes current ${mutation}`, async ({ t, browser }) => {
    const page = await openPage(t, browser, 'http://127.0.0.1');
    await page.setContent(`<div id="ancestor"><div class="drawer" role="dialog" aria-labelledby="title"><h3 id="title">${name}</h3><button role="tab">Profile</button><button role="tab">Access</button><button role="tab">Sessions</button><button role="tab">Identities</button></div></div>`);
    const mutate = (mutation) => {
      const drawer = document.querySelector('.drawer');
      if (mutation === 'role-removed') drawer.removeAttribute('role');
      else if (mutation === 'hidden-ancestor') drawer.parentElement.hidden = true;
      else if (mutation === 'aria-hidden-ancestor') drawer.parentElement.setAttribute('aria-hidden', 'true');
      else if (mutation === 'display-none-ancestor') drawer.parentElement.style.display = 'none';
      else if (mutation === 'visibility-hidden') drawer.style.visibility = 'hidden';
      else drawer.parentElement.append(drawer.cloneNode(true));
    };
    // Instrument Playwright's collection boundary, not production. For the former helper,
    // evaluateAll has already selected its array when this callback runs. For page.evaluate,
    // the same mutation runs immediately before discovery in the single browser evaluation.
    const locatorPrototype = Object.getPrototypeOf(page.getByRole('dialog'));
    const originalAll = locatorPrototype.evaluateAll;
    const originalEvaluate = page.evaluate;
    let injected = false;
    const wrap = (callback) => new Function('value', 'arg', `(${mutate.toString()})(${JSON.stringify(mutation)}); return (${callback.toString()})(value, arg);`);
    locatorPrototype.evaluateAll = function (callback, arg) {
      if (injected) return originalAll.call(this, callback, arg);
      injected = true;
      return originalAll.call(this, wrap(callback), arg);
    };
    page.evaluate = function (callback, arg) {
      if (injected) return originalEvaluate.call(this, callback, arg);
      injected = true;
      return originalEvaluate.call(this, wrap(callback), arg);
    };
    try {
      await assert.rejects(assertReadOnlyUserDrawer(page, name, { timeout: 100 }), mutation === 'duplicate' ? /only one drawer/ : /Timed out/);
      assert.equal(injected, true, 'real browser collection was intercepted');
      const current = await originalEvaluate.call(page, () => [...document.querySelectorAll('.drawer')].map((element) => ({ role: element.getAttribute('role'), visible: element.checkVisibility({ visibilityProperty: true }), tabs: element.querySelectorAll('[role="tab"]').length })));
      assert.ok(current.every((drawer) => drawer.tabs === 4), 'content remains loaded at the boundary');
      console.log('O boundary rejected', JSON.stringify({ mutation, current }));
    } finally {
      locatorPrototype.evaluateAll = originalAll;
      page.evaluate = originalEvaluate;
    }
  });
}

test('labelledby takes precedence and visible children override inherited visibility', async ({ t, gateway, browser }) => {

  const { page, release } = await heldDrawer({ t, gateway, browser }, 'me-first');
  release();
  await assertReadOnlyUserDrawer(page, name);
  await page.getByRole('dialog', { name, exact: true }).evaluate((drawer) => {
    drawer.setAttribute('aria-label', 'Ignored');
    drawer.parentElement.style.visibility = 'hidden';
    drawer.style.visibility = 'visible';
  });
  await assertReadOnlyUserDrawer(page, name);
});

test('a detail never released fails within its bound', async ({ t, gateway, browser }) => {

  const { page } = await heldDrawer({ t, gateway, browser }, 'me-first');
  const snapshots = [];
  const started = performance.now();
  await assert.rejects(assertReadOnlyUserDrawer(page, name, { timeout: 250, onSnapshot: (snapshot) => snapshots.push(snapshot) }), /Timed out/);
  assert.ok(snapshots.length > 0);
  assert.ok(snapshots.every((snapshot) => snapshot.length === 1 && snapshot[0].loading));
  console.log('O bounded', JSON.stringify({ observations: snapshots.length, ms: performance.now() - started, last: snapshots.at(-1) }));
});

for (const mutation of ['missing-tab', 'extra-tab', 'Save', 'Danger zone', 'missing-drawer', 'wrong-name']) {
  test(`rejects ${mutation} without a vacuous success`, async ({ t, gateway, browser }) => {
    const { page, release } = await heldDrawer({ t, gateway, browser }, 'me-first');
    release();
    const drawer = page.getByRole('dialog', { name, exact: true });
    await drawer.getByRole('tab', { name: 'Profile', exact: true }).waitFor();
    await drawer.evaluate((element, mutation) => {
      if (mutation === 'missing-tab') element.querySelector('[role="tab"]').remove();
      else if (mutation === 'missing-drawer') element.remove();
      else if (mutation === 'wrong-name') document.getElementById(element.getAttribute('aria-labelledby')).textContent = 'Not Ada';
      else {
        const button = document.createElement('button');
        button.textContent = mutation === 'extra-tab' ? 'Unexpected' : mutation;
        if (mutation !== 'Save') button.setAttribute('role', 'tab');
        element.append(button);
      }
    }, mutation);
    let observations = 0;
    const started = performance.now();
    await assert.rejects(assertReadOnlyUserDrawer(page, name, {
      timeout: 250,
      onSnapshot: () => { observations++; },
    }), /Timed out|forbidden|Profile|Unexpected/);
    if (['Save', 'Danger zone', 'missing-tab', 'extra-tab'].includes(mutation)) assert.equal(observations, 1, 'loaded violations fail on their first observation');
    console.log('O rejected', JSON.stringify({ mutation, observations, ms: performance.now() - started }));
  });
}

for (const loading of [false, true]) {
  for (const control of ['Save', 'Danger zone']) {
    test(`${control} fails immediately even if removed after observation (${loading ? 'loading' : 'loaded'})`, async ({ t, gateway, browser }) => {
      const { page, release } = await heldDrawer({ t, gateway, browser }, 'me-first');
      if (!loading) {
        release();
        await page.getByRole('dialog', { name, exact: true }).getByRole('tab', { name: 'Profile', exact: true }).waitFor();
      }
      const drawer = page.getByRole('dialog', { name: loading ? 'User' : name, exact: true });
      await drawer.evaluate((element, control) => {
        const button = document.createElement('button');
        button.textContent = control;
        button.id = 'forbidden-control';
        element.append(button);
      }, control);
      let observations = 0;
      let removed;
      await assert.rejects(assertReadOnlyUserDrawer(page, name, { onSnapshot: (snapshot) => {
        observations++;
        assert.equal(snapshot.length, 1);
        assert.equal(snapshot[0].loading, loading);
        // Removal cannot turn this already-observed forbidden control into a retry success.
        removed = page.evaluate(() => document.getElementById('forbidden-control').remove());
      } }), new RegExp(`forbidden ${control}`));
      assert.equal(observations, 1);
      await removed;
      release();
      await assertReadOnlyUserDrawer(page, name);
      console.log('O transient rejected', JSON.stringify({ control, loading, observations, recovery: true }));
    });
  }
}

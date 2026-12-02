import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { READ_ONLY_CAPABILITIES, parseCompiledAddresses, parseCompiledGroups, parseCustomModels, type RequestSpec } from '../../src/client.js';
import { HttpError } from './gateway.js';
import {
  EMPTY_MANAGEMENT_INVENTORY,
  FULL_MANAGEMENT_ACCESS,
  loadManagementInventory,
  managementAccess,
  managementInventoryReducer,
  modelsReadOnly,
  providersPage,
  type ManagementInventory,
  type ManagementInventoryState,
  type ManagementScope,
} from './management-inventory.js';

const GROUPS = '/control/v1/catalogue/groups';
const CAPABILITIES = '/control/compiled/capabilities';
const ADDRESSES = '/control/compiled/addresses';
const DECLARATIONS = '/control/compiled/custom-models';
const STATUS = '/control/v1/catalogue/custom-models';
const VKEYS = '/control/virtual-keys';
const readOnly = {
  schema: 'compiled-admin-capabilities.v1', addresses: false, modelGroups: false, customModels: false,
  modelGroupStrategies: [], failureClasses: [], clientDialects: [],
};
const editable = {
  ...readOnly, addresses: true, customModels: true,
  customModelPolicy: { allowPrivateNetworkOrigins: false, credentialSources: ['environment'], credentialPrefix: 'EXAMPLE_', protocols: ['openai.chat-completions', 'openai.responses', 'anthropic.messages'], messagesApiVersion: '2023-06-01' },
};
const catalogue = { data: [{ groupId: 'sample-group', publicModelId: 'sample-model', clientDialectId: 'sample.dialect', enabled: true, listed: true }], model_groups: [] };
const addresses = { sources: [], intent: { sourceEdits: {}, addresses: {} }, addresses: [], problems: [], modelGroups: [], serving: { memberOnly: [], unaddressed: [] } };
const declarations = { customModels: [{ publicModelId: 'custom-example', baseUrl: 'https://models.example.test/v1', upstreamModelId: 'sample-model', protocol: 'openai.chat-completions' }] };
const status = { customModels: [{ publicModelId: 'custom-example', status: 'serving' }] };
const previousInventory: ManagementInventory = {
  groups: [], modelGroupInventory: [], deployments: [], keys: [], vkeys: [], addresses: null, customModels: null, capabilities: READ_ONLY_CAPABILITIES,
};
const sensitiveInventory: ManagementInventory = {
  ...previousInventory,
  groups: parseCompiledGroups(catalogue),
  addresses: parseCompiledAddresses(addresses),
  customModels: parseCustomModels(declarations, status),
};

function holdRequests(signal: AbortSignal) {
  const calls: string[] = [];
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void }>();
  const request = (spec: RequestSpec, suppliedSignal?: AbortSignal): Promise<unknown> => {
    assert.equal(suppliedSignal, signal, 'every read shares the page load lifetime');
    assert.equal(spec.method, 'GET');
    calls.push(spec.url);
    return new Promise((resolve, reject) => pending.set(spec.url, { resolve, reject }));
  };
  const reply = (url: string, json: unknown) => {
    const held = pending.get(url);
    assert.ok(held, `${url} started without waiting for unrelated reads`);
    pending.delete(url);
    held.resolve(json);
  };
  const refuse = (url: string, error: unknown) => {
    const held = pending.get(url);
    assert.ok(held, `${url} was requested`);
    pending.delete(url);
    held.reject(error);
  };
  return { request, calls, reply, refuse };
}

describe('management inventory refresh state', () => {
  const scope: ManagementScope = {
    kind: 'models', userManagement: true, access: FULL_MANAGEMENT_ACCESS, request: async () => ({}), sessionKey: 'example-session', ready: true, grants: 'example-grants',
  };
  const data = previousInventory;
  const loaded = {
    scope, status: 'success' as const, data, error: '',
  };

  it('keeps the same Models inventory mounted through refresh and replaces it only when complete', () => {
    const refreshing = managementInventoryReducer(loaded, { type: 'start', scope });
    assert.equal(refreshing.status, 'loading');
    assert.equal(refreshing.data, data);
    const next = { ...data, addresses: null };
    const refreshed = managementInventoryReducer(refreshing, { type: 'success', scope, data: next });
    assert.equal(refreshed.status, 'success');
    assert.equal(refreshed.data, next);
  });

  it('retains known Models after a failed refresh and clears the error on retry', () => {
    const refreshing = managementInventoryReducer(loaded, { type: 'start', scope });
    const failed = managementInventoryReducer(refreshing, { type: 'error', scope, error: new Error('Refresh unavailable') });
    assert.equal(failed.status, 'error');
    assert.equal(failed.data, data);
    assert.equal(failed.error, 'Refresh unavailable');
    const retrying = managementInventoryReducer(failed, { type: 'start', scope });
    assert.equal(retrying.data, data);
    assert.equal(retrying.error, '');
  });

  it('clears retained Models if inventory access is refused', () => {
    for (const status of [401, 403]) {
      const failed = managementInventoryReducer(loaded, { type: 'error', scope, error: new HttpError(status, 'Access refused') });
      assert.equal(failed.data, null);
      assert.equal(failed.status, 'error');
    }
  });

  it('discards old-principal data and late success or error results', () => {
    const nextScope = { ...scope, request: async () => ({}) };
    const loading = managementInventoryReducer(loaded, { type: 'start', scope: nextScope });
    assert.equal(loading.data, null);
    assert.equal(managementInventoryReducer(loading, { type: 'success', scope, data }), loading);
    assert.equal(managementInventoryReducer(loading, { type: 'error', scope, error: new Error('Old request') }), loading);
    assert.equal(managementInventoryReducer(loading, { type: 'unavailable', scope, field: 'customModels' }), loading);
  });

  it('discards inaccessible details and late results when grants change within a session', () => {
    const nextScope = { ...scope, grants: 'narrowed-grants' };
    const loading = managementInventoryReducer(loaded, { type: 'start', scope: nextScope });
    assert.equal(loading.data, null);
    assert.equal(managementInventoryReducer(loading, { type: 'success', scope, data }), loading);
    assert.equal(managementInventoryReducer(loading, { type: 'error', scope, error: new HttpError(403, 'Old grants') }), loading);
  });

  it('does not retain a previous page or signed-out inventory', () => {
    for (const nextScope of [{ ...scope, kind: 'providers' as const }, { ...scope, sessionKey: '' }, { ...scope, ready: false }]) {
      assert.equal(managementInventoryReducer(loaded, { type: 'start', scope: nextScope }).data, null);
    }
    const signedOut = managementInventoryReducer(loaded, { type: 'start', scope: { ...scope, sessionKey: '' } });
    assert.equal(signedOut.status, 'idle');
    const initial = managementInventoryReducer(EMPTY_MANAGEMENT_INVENTORY, { type: 'start', scope });
    assert.equal(initial.data, null);
  });

});

describe('management inventory loading', () => {
  // The optional read a session may skip: custom models, whose declarations need credentials.read.
  const asAccess = (flags: { readonly readCustomModels: boolean }) => ({ ...FULL_MANAGEMENT_ACCESS, credentials: flags.readCustomModels });
  for (const access of [
    { readCustomModels: false },
    { readCustomModels: true },
  ]) {
    it(`keeps catalogue and addresses when optional reads are denied: ${JSON.stringify(access)}`, async () => {
      const calls: string[] = [];
      const inventory = await loadManagementInventory('models', true, asAccess(access), async (spec) => {
        calls.push(spec.url);
        if (spec.url === GROUPS) return catalogue;
        if (spec.url === CAPABILITIES) return editable;
        if (spec.url === ADDRESSES) return addresses;
        if (spec.url === DECLARATIONS && access.readCustomModels) return declarations;
        if (spec.url === STATUS && access.readCustomModels) return status;
        throw new HttpError(403, 'Optional read forbidden');
      }, new AbortController().signal);
      assert.equal(inventory.groups[0]?.publicModelId, 'sample-model');
      assert.deepEqual(inventory.addresses?.addresses, []);
      assert.equal(calls.includes(VKEYS), false, 'the Models page names no virtual key');
      assert.equal(calls.includes(DECLARATIONS), access.readCustomModels);
      assert.equal(calls.includes(STATUS), access.readCustomModels);
      assert.deepEqual(inventory.vkeys, []);
      assert.equal(inventory.customModels?.[0]?.status ?? null, access.readCustomModels ? 'served' : null);
    });
  }

  it('degrades only optional details when stale session grants cause optional 403s', async () => {
    const calls: string[] = [];
    const inventory = await loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, async (spec) => {
      calls.push(spec.url);
      if (spec.url === GROUPS) return catalogue;
      if (spec.url === CAPABILITIES) return editable;
      if (spec.url === ADDRESSES) return addresses;
      assert.equal(spec.url, DECLARATIONS);
      throw new HttpError(403, 'Grants changed');
    }, new AbortController().signal);
    assert.equal(inventory.groups[0]?.publicModelId, 'sample-model');
    assert.deepEqual(inventory.addresses?.addresses, []);
    assert.equal(inventory.customModels, null);
    assert.equal(calls.includes(STATUS), false);
  });

  for (const scenario of [
    { denied: [DECLARATIONS], required: ADDRESSES, fields: ['customModels'] },
    { denied: [DECLARATIONS], required: GROUPS, fields: ['customModels'] },
  ] as const) {
    for (const deniedFirst of [true, false]) {
      it(`redacts ${scenario.fields.join(' and ')} through a failed refresh when optional refusals finish ${deniedFirst ? 'first' : 'last'}`, async () => {
        const { signal } = new AbortController();
        const held = holdRequests(signal);
        const scope: ManagementScope = { kind: 'models', userManagement: true, access: FULL_MANAGEMENT_ACCESS, request: held.request, sessionKey: 'example-session', ready: true, grants: 'stale-grants' };
        let state: ManagementInventoryState = managementInventoryReducer(
          { scope, status: 'success', data: sensitiveInventory, error: '' }, { type: 'start', scope },
        );
        const loaded = loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, held.request, signal, (field: 'customModels') => {
          state = managementInventoryReducer(state, { type: 'unavailable', scope, field });
        }).catch((error: unknown) => {
          state = managementInventoryReducer(state, { type: 'error', scope, error });
          return error;
        });
        if (scenario.required !== GROUPS) held.reply(GROUPS, catalogue);
        held.reply(CAPABILITIES, editable);
        await setImmediate();
        if (scenario.required !== ADDRESSES) held.reply(ADDRESSES, addresses);
        await setImmediate();
        const failure = new HttpError(503, 'Required inventory unavailable');
        let redactedWhilePending = true;
        const deny = async () => {
          for (const path of scenario.denied) held.refuse(path, new HttpError(403, 'Optional inventory refused'));
          await setImmediate();
        };
        if (deniedFirst) {
          await deny();
          redactedWhilePending = scenario.fields.every((field) => state.data?.[field] === null);
          held.refuse(scenario.required, failure);
        } else {
          held.refuse(scenario.required, failure);
          await setImmediate();
          await deny();
        }
        assert.equal(await loaded, failure, 'the required error retains its identity');
        assert.equal(state.status, 'error');
        assert.equal(state.error, failure.message);
        assert.equal(state.data?.groups, sensitiveInventory.groups);
        assert.equal(state.data?.addresses, sensitiveInventory.addresses);
        for (const field of ['customModels'] as const) {
          assert.equal(state.data?.[field], scenario.fields.some((denied) => denied === field) ? null : sensitiveInventory[field]);
        }
        assert.equal(redactedWhilePending, true, 'redact while the required read is still pending');
      });
    }
  }

  it('redacts known-denied details before required capabilities fail', async () => {
    const { signal } = new AbortController();
    const held = holdRequests(signal);
    const scope: ManagementScope = { kind: 'models', userManagement: true, access: FULL_MANAGEMENT_ACCESS, request: held.request, sessionKey: 'example-session', ready: true, grants: 'example-grants' };
    let state: ManagementInventoryState = { scope, status: 'loading', data: sensitiveInventory, error: '' };
    const loaded = loadManagementInventory('models', true, asAccess({ readCustomModels: false }), held.request, signal, (field) => {
      state = managementInventoryReducer(state, { type: 'unavailable', scope, field });
    });
    assert.equal(state.data?.customModels, null);
    const failure = new HttpError(503, 'Capabilities unavailable');
    const rejected = assert.rejects(loaded, (error) => error === failure);
    held.reply(GROUPS, catalogue);
    held.refuse(CAPABILITIES, failure);
    await rejected;
    state = managementInventoryReducer(state, { type: 'error', scope, error: failure });
    assert.equal(state.data?.groups, sensitiveInventory.groups);
    assert.equal(state.data?.addresses, sensitiveInventory.addresses);
    assert.equal(state.data?.customModels, null);
  });

  for (const path of [DECLARATIONS]) {
    for (const statusCode of [401, 503]) {
      it(`preserves optional ${path} failures with status ${statusCode}`, async () => {
        const failure = new HttpError(statusCode, 'Read unavailable');
        await assert.rejects(loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, async (spec) => {
          if (spec.url === GROUPS) return catalogue;
          if (spec.url === CAPABILITIES) return editable;
          if (spec.url === ADDRESSES) return addresses;
          if (spec.url === path) throw failure;
          if (spec.url === DECLARATIONS) return declarations;
          assert.equal(spec.url, STATUS);
          return status;
        }, new AbortController().signal), (error) => error === failure);
      });
    }
  }

  for (const path of [GROUPS, CAPABILITIES, ADDRESSES, STATUS]) {
    for (const statusCode of [401, 403, 503]) {
      it(`preserves required ${path} failures with status ${statusCode}`, async () => {
        const failure = new HttpError(statusCode, 'Required read unavailable');
        await assert.rejects(loadManagementInventory('models', true, asAccess({ readCustomModels: path === STATUS }), async (spec) => {
          if (spec.url === path) throw failure;
          if (spec.url === GROUPS) return catalogue;
          if (spec.url === CAPABILITIES) return editable;
          if (spec.url === ADDRESSES) return addresses;
          if (spec.url === DECLARATIONS) return declarations;
          assert.equal(spec.url, STATUS);
          return status;
        }, new AbortController().signal), (error) => error === failure);
      });
    }
  }

  for (const path of [DECLARATIONS]) {
    it(`preserves legacy ${path} refusals: only a user-management session degrades them`, async () => {
      const failure = new HttpError(403, 'Legacy access refused');
      // A gateway without user management reads with full access (`managementAccess(null)`).
      await assert.rejects(loadManagementInventory('models', false, FULL_MANAGEMENT_ACCESS, async (spec) => {
        if (spec.url === '/control/status') return {};
        if (spec.url === '/v1/compiled/groups') return catalogue;
        if (spec.url === CAPABILITIES) return editable;
        if (spec.url === ADDRESSES) return addresses;
        if (spec.url === path) throw failure;
        if (spec.url === DECLARATIONS) return declarations;
        if (spec.url === '/v1/compiled/custom-models') return status;
        assert.fail(`Unexpected read ${spec.url}`);
      }, new AbortController().signal), (error) => error === failure);
    });
  }

  it('overlaps independent Models reads and publishes only the complete inventory', async () => {
    const { signal } = new AbortController();
    const held = holdRequests(signal);
    let completed = false;
    const loaded = loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, held.request, signal).then((inventory) => {
      completed = true;
      return inventory;
    });
    assert.deepEqual(held.calls, [GROUPS, CAPABILITIES]);
    held.reply(CAPABILITIES, editable);
    await setImmediate();
    assert.deepEqual(held.calls, [GROUPS, CAPABILITIES, ADDRESSES, DECLARATIONS]);
    held.reply(ADDRESSES, addresses);
    held.reply(DECLARATIONS, declarations);
    await setImmediate();
    assert.deepEqual(held.calls, [GROUPS, CAPABILITIES, ADDRESSES, DECLARATIONS, STATUS]);
    held.reply(STATUS, status);
    await setImmediate();
    assert.equal(completed, false, 'a pending catalogue cannot expose a partial editor');
    held.reply(GROUPS, catalogue);
    const inventory = await loaded;
    assert.equal(inventory.groups[0]?.publicModelId, 'sample-model');
    assert.equal(inventory.customModels?.[0]?.status, 'served');
    assert.deepEqual(inventory.addresses?.addresses, []);
    assert.deepEqual(inventory.keys, []);
  });

  it('does not probe editor endpoints on a read-only gateway', async () => {
    const calls: string[] = [];
    const inventory = await loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, async (spec) => {
      calls.push(spec.url);
      if (spec.url === GROUPS) return catalogue;
      assert.equal(spec.url, CAPABILITIES);
      return readOnly;
    }, new AbortController().signal);
    assert.deepEqual(calls, [GROUPS, CAPABILITIES]);
    assert.equal(inventory.addresses, null);
    assert.equal(inventory.customModels, null);
  });

  it('does not fetch custom status when session permissions refuse declarations', async () => {
    const calls: string[] = [];
    const inventory = await loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, async (spec) => {
      calls.push(spec.url);
      if (spec.url === GROUPS) return catalogue;
      if (spec.url === CAPABILITIES) return { ...editable, addresses: false };
      assert.equal(spec.url, DECLARATIONS);
      throw new HttpError(403, 'permission required');
    }, new AbortController().signal);
    assert.deepEqual(calls, [GROUPS, CAPABILITIES, DECLARATIONS]);
    assert.equal(inventory.customModels, null);
  });

  it('does not ask for custom declarations a reader without credentials.read would be refused', async () => {
    const calls: string[] = [];
    const inventory = await loadManagementInventory('models', true, { ...FULL_MANAGEMENT_ACCESS, credentials: false }, async (spec) => {
      calls.push(spec.url);
      if (spec.url === GROUPS) return catalogue;
      assert.equal(spec.url, CAPABILITIES);
      return { ...editable, addresses: false };
    }, new AbortController().signal);
    assert.deepEqual(calls, [GROUPS, CAPABILITIES]);
    assert.equal(inventory.customModels, null);
  });

  it('preserves custom declaration failures other than the session permission exception', async () => {
    const failure = new HttpError(503, 'custom models unavailable');
    await assert.rejects(loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, async (spec) => {
      if (spec.url === GROUPS) return catalogue;
      if (spec.url === CAPABILITIES) return { ...editable, addresses: false };
      assert.equal(spec.url, DECLARATIONS);
      throw failure;
    }, new AbortController().signal), (error) => error === failure);
  });

  for (const [first, second] of [[CAPABILITIES, GROUPS], [GROUPS, CAPABILITIES]] as const) {
    for (const status of [401, 403]) {
      it(`clears retained Models when ${first} fails transiently before ${second} refuses access with ${status}`, async () => {
        const { signal } = new AbortController();
        const held = holdRequests(signal);
        let completed = false;
        const loaded = loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, held.request, signal).catch((error: unknown) => {
          completed = true;
          return error;
        });
        held.refuse(first, new HttpError(503, 'Temporarily unavailable'));
        await setImmediate();
        assert.equal(completed, false, 'the first failure cannot decide whether old inventory is safe to retain');
        const refusal = new HttpError(status, 'Inventory access refused');
        held.refuse(second, refusal);
        const error = await loaded;
        assert.equal(error, refusal);
        const scope: ManagementScope = { kind: 'models', userManagement: true, access: FULL_MANAGEMENT_ACCESS, request: held.request, sessionKey: 'example-session', ready: true, grants: 'example-grants' };
        const failed = managementInventoryReducer({ scope, status: 'loading', data: previousInventory, error: '' }, { type: 'error', scope, error });
        assert.equal(failed.data, null);
      });
    }
  }

  it('does not promote the permitted custom declarations 403 over an unrelated transient failure', async () => {
    const { signal } = new AbortController();
    const held = holdRequests(signal);
    const loaded = loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, held.request, signal);
    const failure = new HttpError(503, 'Addresses unavailable');
    const rejected = assert.rejects(loaded, (error) => error === failure);
    held.reply(GROUPS, catalogue);
    held.reply(CAPABILITIES, editable);
    await setImmediate();
    held.refuse(ADDRESSES, failure);
    await setImmediate();
    held.refuse(DECLARATIONS, new HttpError(403, 'Credentials permission required'));
    await rejected;
    assert.equal(held.calls.includes(STATUS), false);
  });

  it('cancels settled-read joins without waiting for stale transports or publishing their later refusals', async () => {
    const controller = new AbortController();
    const held = holdRequests(controller.signal);
    const redactions: string[] = [];
    let completed = false;
    const loaded = loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, held.request, controller.signal, (field) => { redactions.push(field); }).catch((error: unknown) => {
      completed = true;
      return error;
    });
    held.reply(CAPABILITIES, editable);
    await setImmediate();
    held.refuse(ADDRESSES, new HttpError(503, 'Temporarily unavailable'));
    await setImmediate();
    controller.abort();
    await setImmediate();
    const cancelledBeforeTransports = completed;
    held.refuse(GROUPS, new HttpError(401, 'Old session refused'));
    held.refuse(DECLARATIONS, new HttpError(403, 'Old permissions refused'));
    assert.equal(await loaded, controller.signal.reason);
    assert.equal(cancelledBeforeTransports, true);
    await setImmediate();
    assert.deepEqual(held.calls, [GROUPS, CAPABILITIES, ADDRESSES, DECLARATIONS]);
    assert.deepEqual(redactions, [], 'an aborted transport cannot redact a newer refresh');
  });

  it('establishes legacy control access before starting any inventory request', async () => {
    const controller = new AbortController();
    const held = holdRequests(controller.signal);
    const loaded = loadManagementInventory('models', false, FULL_MANAGEMENT_ACCESS, held.request, controller.signal);
    assert.deepEqual(held.calls, ['/control/status']);
    const failure = new HttpError(401, 'master key refused');
    const rejected = assert.rejects(loaded, (error) => error === failure);
    held.refuse('/control/status', failure);
    await rejected;
    assert.deepEqual(held.calls, ['/control/status']);
  });

  it('stops dependent reads and rejects stale results after the page load is cancelled', async () => {
    const controller = new AbortController();
    const held = holdRequests(controller.signal);
    const loaded = loadManagementInventory('models', true, FULL_MANAGEMENT_ACCESS, held.request, controller.signal);
    controller.abort();
    const rejected = assert.rejects(loaded, (error) => error === controller.signal.reason);
    // Even a transport which completes after cancellation cannot start editors.
    held.reply(CAPABILITIES, editable);
    held.reply(GROUPS, catalogue);
    await rejected;
    assert.deepEqual(held.calls, [GROUPS, CAPABILITIES]);
  });

  for (const [kind, path] of [['providers', '/control/keys'], ['vkeys', VKEYS]] as const) {
    it(`preserves the ${kind} page's catalogue-before-list ordering`, async () => {
      const controller = new AbortController();
      const held = holdRequests(controller.signal);
      const loaded = loadManagementInventory(kind, true, FULL_MANAGEMENT_ACCESS, held.request, controller.signal);
      assert.deepEqual(held.calls, [GROUPS]);
      held.reply(GROUPS, catalogue);
      await setImmediate();
      assert.deepEqual(held.calls, [GROUPS, path]);
      held.reply(path, []);
      const inventory = await loaded;
      assert.equal(inventory.addresses, null);
      assert.equal(inventory.customModels, null);
      assert.deepEqual(inventory.keys, []);
      assert.deepEqual(inventory.vkeys, []);
    });
  }

  // A developer or a workspace role: catalogue.read alone install-wide, so credential bindings are not theirs to read.
  const workspaceReader = { credentials: false, catalogue: false };

  it('reads Models without the custom declarations a reader may not read install-wide, which would refuse the whole page', async () => {
    const { signal } = new AbortController();
    const held = holdRequests(signal);
    const loaded = loadManagementInventory('models', true, workspaceReader, held.request, signal);
    held.reply(GROUPS, catalogue);
    held.reply(CAPABILITIES, editable);
    await setImmediate();
    held.reply(ADDRESSES, addresses);
    const inventory = await loaded;
    assert.deepEqual(held.calls, [GROUPS, CAPABILITIES, ADDRESSES], 'nor custom declarations, which need credentials.read');
    assert.deepEqual(inventory.addresses?.addresses, []);
    assert.equal(inventory.customModels, null);
  });

  it('reads no credential bindings for a reader without them', async () => {
    const calls: string[] = [];
    const inventory = await loadManagementInventory('providers', true, workspaceReader, async (spec) => {
      calls.push(spec.url);
      assert.equal(spec.url, GROUPS);
      return catalogue;
    }, new AbortController().signal);
    assert.deepEqual(calls, [GROUPS]);
    assert.deepEqual(inventory.keys, []);
  });
});

describe('management access', () => {

  it('gives the master key and a gateway without user management every read and change', () => {
    assert.equal(managementAccess(null, null), FULL_MANAGEMENT_ACCESS);
    assert.equal(managementAccess('master', null), FULL_MANAGEMENT_ACCESS);
  });



  it('shows the Providers page only once /me says which: the credential bindings to their readers, the workspace\'s providers to everyone else', () => {
    assert.equal(providersPage(null), 'loading', 'never the bindings\' page, explainer and Add key first');
    assert.equal(providersPage(FULL_MANAGEMENT_ACCESS), 'credentials');
    assert.equal(providersPage({ credentials: true, catalogue: false }), 'credentials');
    assert.equal(providersPage({ credentials: false, catalogue: true }), 'workspace');
  });

  it('makes only the Models page read-only without catalogue.manage', () => {
    const credentialAdmin = { credentials: true, catalogue: false };
    assert.equal(modelsReadOnly('models', credentialAdmin), true);
    assert.equal(modelsReadOnly('models', FULL_MANAGEMENT_ACCESS), false);
    assert.equal(modelsReadOnly('models', null), false, 'nothing is judged before /me is read');
    // The Providers page keeps saying its bindings are shared by every workspace.
    assert.equal(modelsReadOnly('providers', credentialAdmin), false);
    assert.equal(modelsReadOnly('vkeys', credentialAdmin), false);
  });
});

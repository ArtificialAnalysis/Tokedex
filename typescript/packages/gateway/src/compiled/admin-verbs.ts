// Address and ModelGroup edits as `tokedex-gateway` verbs: the manager the
// control routes use, over the same StoreState, recording the audit each route
// records. Results are structured and secret-free.

import { parseArgs } from 'node:util';
import { GatewayError } from '@tokedex/engine';
import type { StoreState } from '../config/store-state.js';
import type { VerbResult } from '../control-plane/cli-verbs.js';
import { createAdminAddressManager, narrowAdminAddressChanges, type AdminSourceEditPatch } from './admin-addresses.js';
import { compiledAdminCapabilities } from './admin-capabilities.js';
import { adminSourceProviderOrder, narrowAdminSourceRouting } from './admin-configuration.js';
import type { AdminCustomModelManager } from './admin-custom-models.js';
import type { AdminInstalledAuthority } from './admin-lifecycle.js';

export function dispatchCompiledVerb(
  state: StoreState,
  resource: string,
  action: string,
  rest: readonly string[],
  installed: AdminInstalledAuthority,
  customModels: Pick<AdminCustomModelManager, 'policy' | 'credentialSources'>,
): VerbResult | undefined {
  const manager = createAdminAddressManager(installed);
  switch (`${resource} ${action}`) {
    case 'admin capabilities':
      verbFlags(rest, [], 'admin capabilities');
      return { data: { capabilities: compiledAdminCapabilities(manager.view(state), customModels, manager.strategyView(state)) } };
    case 'model-group-strategies list':
      verbFlags(rest, [], 'model-group-strategies list');
      return { data: { strategies: manager.strategyView(state) } };
    case 'model-group-strategies explain': {
      const flags = verbFlags(rest, ['id', 'model-group'], 'model-group-strategies explain');
      return { data: { explanations: manager.explainStrategy(state, required(flags, 'id', 'model-group-strategies explain'), flags['model-group'] as string | undefined) } };
    }
    case 'model-group-strategies put': {
      const flags = verbFlags(rest, ['id', 'json'], 'model-group-strategies put');
      const id = required(flags, 'id', 'model-group-strategies put');
      const json = required(flags, 'json', 'model-group-strategies put');
      const existed = manager.hasStrategy(state, id);
      return { data: { strategy: { id, outcome: existed ? 'replaced' : 'created' } }, nextState: manager.putStrategyJson(state, id, json),
        audit: { action: existed ? 'compiled_group.update' : 'compiled_group.create', resource: { type: 'model_group_strategy', id }, changedFields: ['adminConfiguration'] } };
    }
    case 'model-group-strategies remove': {
      const id = required(verbFlags(rest, ['id'], 'model-group-strategies remove'), 'id', 'model-group-strategies remove');
      return { data: { removed: id }, nextState: manager.deleteStrategy(state, id),
        audit: { action: 'compiled_group.delete', resource: { type: 'model_group_strategy', id }, changedFields: ['adminConfiguration'] } };
    }
    case 'source-edits order': {
      const verb = 'source-edits order';
      const flags = verbFlags(rest, ['id', 'provider-order', 'default-order'], verb);
      const id = required(flags, 'id', verb);
      const restore = flags['default-order'] === true;
      if (restore === (flags['provider-order'] !== undefined)) throw new GatewayError('BadRequest', `${verb} takes exactly one of --provider-order or --default-order`);
      const providerOrder = restore ? null : commaSeparatedOrder(required(flags, 'provider-order', verb), verb);
      const nextState = manager.editSource(state, id, { routing: providerOrder === null ? null : { providerOrder } });
      return {
        data: { sourceEdit: { id, providerOrder, order: adminSourceProviderOrder(installed.authoring, nextState.adminConfiguration!.aliases, id) ?? [] } },
        nextState,
        audit: { action: 'compiled_group.update', resource: { type: 'public_exposure_group', id }, changedFields: ['adminConfiguration'] },
      };
    }
    case 'source-edits remove':
    case 'model-group-edits remove': {
      const verb = `${resource} ${action}`;
      const id = required(verbFlags(rest, ['id'], verb), 'id', verb);
      return {
        data: { removed: id },
        nextState: resource === 'source-edits'
          ? manager.removeStaleSourceEdit(state, id)
          : manager.removeStaleReviewedModelGroupEdit(state, id),
        audit: { action: 'compiled_group.delete', resource: { type: 'public_exposure_group', id }, changedFields: ['adminConfiguration'] },
      };
    }
    case 'model-groups list': {
      return { data: { modelGroups: manager.view(state).modelGroups.map((group) => ({
        id: group.modelGroupId, origin: group.origin, enabled: group.enabled, listed: group.listed,
        addresses: group.addresses.map((entry) => ({ clientDialect: entry.clientDialectId, address: entry.address })),
      })) } };
    }
    case 'model-groups put': {
      const flags = verbFlags(rest, ['id', 'json'], 'model-groups put');
      const id = required(flags, 'id', 'model-groups put');
      const body = parseJson(required(flags, 'json', 'model-groups put'));
      const existed = manager.hasModelGroup(state, id);
      return {
        data: { modelGroup: { id, outcome: existed ? 'replaced' : 'created' } },
        nextState: manager.putModelGroup(state, id, body),
        audit: { action: existed ? 'compiled_group.update' : 'compiled_group.create', resource: { type: 'public_exposure_group', id }, changedFields: ['adminConfiguration'] },
      };
    }
    case 'model-groups remove': {
      const id = required(verbFlags(rest, ['id'], 'model-groups remove'), 'id', 'model-groups remove');
      return {
        data: { removed: id },
        nextState: manager.deleteModelGroup(state, id),
        audit: { action: 'compiled_group.delete', resource: { type: 'public_exposure_group', id }, changedFields: ['adminConfiguration'] },
      };
    }
    case 'model-groups edit': {
      const flags = verbFlags(rest, ['id', 'enabled', 'listed'], 'model-groups edit');
      const id = required(flags, 'id', 'model-groups edit');
      const patch: AdminSourceEditPatch = {
        ...(flags['enabled'] === undefined ? {} : { enabled: booleanFlag(flags['enabled'], 'enabled') }),
        ...(flags['listed'] === undefined ? {} : { listed: booleanFlag(flags['listed'], 'listed') }),
      };
      if (Object.keys(patch).length === 0) throw new GatewayError('BadRequest', 'model-groups edit requires --enabled or --listed');
      const onlyEnabled = patch.listed === undefined;
      return {
        data: { modelGroup: { id, ...patch } },
        nextState: manager.editReviewedModelGroup(state, id, patch),
        audit: {
          action: onlyEnabled ? (patch.enabled ? 'compiled_group.enable' : 'compiled_group.disable') : 'compiled_group.update',
          resource: { type: 'public_exposure_group', id },
          changedFields: [...(patch.enabled === undefined ? [] : ['enabled' as const]), ...(patch.listed === undefined ? [] : ['adminConfiguration' as const])],
        },
      };
    }
    case 'addresses list': {
      return { data: { addresses: manager.view(state).addresses.map((row) => ({
        clientDialect: row.clientDialectId, address: row.address,
        modelGroup: row.modelGroupId ?? null, group: row.modelGroupId === undefined ? row.sourceGroupId ?? null : null,
        origin: row.origin,
      })) } };
    }
    case 'addresses set':
    case 'addresses remove': {
      const set = action === 'set';
      const verb = `addresses ${action}`;
      const flags = verbFlags(rest, set ? ['client-dialect', 'address', 'group', 'model-group', 'release', 'replaces', 'listed'] : ['client-dialect', 'address'], verb);
      const targets = ['group', 'model-group', 'release'].filter((flag) => flags[flag] !== undefined);
      if (set && targets.length !== 1) throw new GatewayError('BadRequest', 'addresses set takes exactly one of --group, --model-group or --release');
      const target = !set || flags['release'] !== undefined ? null
        : flags['group'] !== undefined ? { sourceGroupId: flags['group'] } : { modelGroupId: flags['model-group'] };
      const change = {
        clientDialectId: required(flags, 'client-dialect', verb),
        address: required(flags, 'address', verb),
        entry: set ? {
          target,
          replaces: typeof flags['replaces'] === 'string' ? flags['replaces'] : null,
          ...(flags['listed'] === undefined ? {} : { listed: booleanFlag(flags['listed'], 'listed') }),
        } : null,
      };
      const changes = narrowAdminAddressChanges({ changes: [change] });
      const audit = manager.audit(state, changes);
      return {
        data: { address: { clientDialect: change.clientDialectId, address: change.address, outcome: set ? 'set' : 'removed' } },
        nextState: manager.editAddresses(state, changes),
        audit: {
          action: `compiled_group.${audit.action}`,
          resource: { type: 'public_exposure_group', id: `${change.clientDialectId}/${change.address.slice(0, 128)}` },
          changedFields: [...(audit.reviewedAddressChanged ? ['modelId' as const] : []), 'adminConfiguration'],
        },
      };
    }
    default:
      return undefined;
  }
}

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['release', 'default-order']);

/** A provider order as the admin CLI takes it: provider ids, comma-separated, first tried first. */
function commaSeparatedOrder(value: string, verb: string): readonly string[] {
  try {
    return narrowAdminSourceRouting({ providerOrder: value.split(',').map((entry) => entry.trim()) }).providerOrder;
  } catch {
    throw new GatewayError('BadRequest', `${verb} --provider-order takes one to 256 distinct catalogue provider ids, comma-separated`);
  }
}

function verbFlags(rest: readonly string[], names: readonly string[], verb: string): Record<string, string | boolean | undefined> {
  try {
    return parseArgs({
      args: [...rest],
      strict: true,
      options: Object.fromEntries(names.map((name) => [name, { type: BOOLEAN_FLAGS.has(name) ? 'boolean' as const : 'string' as const }])),
    }).values;
  } catch (error) {
    throw new GatewayError('BadRequest', `${verb}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function required(flags: Record<string, string | boolean | undefined>, flag: string, verb: string): string {
  const value = flags[flag];
  if (typeof value !== 'string' || value === '') throw new GatewayError('BadRequest', `${verb} requires --${flag}`);
  return value;
}

function booleanFlag(value: string | boolean | undefined, flag: string): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new GatewayError('BadRequest', `--${flag} takes true or false`);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new GatewayError('BadRequest', '--json must be a JSON ModelGroup object');
  }
}

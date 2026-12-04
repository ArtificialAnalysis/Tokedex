// Whether a catalogue upgrade can be adopted without a person, from the same
// review `catalogue preview` prints. An upgrade stops for review when it
// cannot be compared, disables an operator entry, takes a model from a key
// that names it, or leaves a built-in router without members. Everything
// else it changes is listed, not stopped on.
import type { DisabledAdminEntry } from '../compiled/admin-references.js';

/** An active key with an explicit model scope that would lose addresses it serves today. */
export interface ScopedAccessLoss {
  readonly keyId: string | null;
  /** `<public model id> on <client dialect>`, sorted. */
  readonly addresses: readonly string[];
}

export interface CatalogueUpgradeVerdict {
  readonly verdict: 'automatic' | 'review';
  /** One plain-language reason per failed condition; empty when automatic. */
  readonly reasons: readonly string[];
}

export interface CatalogueUpgradeFacts {
  readonly added: readonly unknown[] | null;
  readonly removed: readonly unknown[] | null;
  readonly changed: readonly unknown[] | null;
  readonly disabled: readonly DisabledAdminEntry[];
  readonly scopedAccessLost: readonly ScopedAccessLoss[] | null;
  readonly customModelsShadowed: readonly string[] | null;
  /** Custom models on a catalogue provider's API and key that the new catalogue no longer admits; null when uncompared. */
  readonly customModelsUnavailable?: readonly { readonly publicModelId: string; readonly reason: string }[] | null;
  /** Custom router members naming a custom model the upgrade disables. */
  readonly customRouterMembersLost?: readonly { readonly modelGroupId: string; readonly customModel: string }[];
  /** Keys naming a built-in router whose stored resolution this build cannot compute. */
  readonly scopedRoutersUncompared?: readonly string[];
  /** The access store holding key scopes could not be read. */
  readonly keyScopesUnavailable?: true;
  readonly detachedPlan?: { readonly effective: object };
}

const LABELS: Record<DisabledAdminEntry['kind'], string> = {
  'address': 'Alias',
  'model-group': 'Custom router',
  'model-group-member': 'Custom router member',
  'model-group-edit': 'Router edit',
  'model-group-strategy': 'Router strategy',
  'operator-strategy': 'Operator strategy',
  'source-edit': 'Source edit',
  'key-scope': 'Key scope',
};

type RouterReview = { readonly id: string; readonly status: string; readonly reason?: string;
  readonly row?: { readonly clientDialects?: readonly { readonly clientDialectId: string; readonly candidates: readonly unknown[] }[] } };

export function classifyCatalogueUpgrade(review: CatalogueUpgradeFacts,
  detachedRouters: readonly { readonly modelGroupId: string; readonly publicModelId: string }[] = []): CatalogueUpgradeVerdict {
  const reasons: string[] = [];
  if (review.added === null || review.removed === null || review.changed === null || review.customModelsShadowed === null) {
    reasons.push('This gateway cannot compare the stored catalogue with its own, so it cannot describe the change.');
  } else if (review.keyScopesUnavailable === true || review.scopedAccessLost === null) {
    reasons.push('This gateway could not read API key scopes from the access store, so it cannot check whether a key would lose a model.');
  }
  for (const entry of review.disabled) {
    const marker = entry.message.indexOf(' disabled: ');
    reasons.push(`${LABELS[entry.kind]} ${JSON.stringify(entry.id)} would be disabled${marker < 0 ? '' : `: ${entry.message.slice(marker + ' disabled: '.length)}`}.`);
  }
  for (const id of review.customModelsShadowed ?? []) {
    reasons.push(`Custom model ${JSON.stringify(id)} would be disabled: the new catalogue serves a model or alias with the same id.`);
  }
  for (const { publicModelId, reason } of review.customModelsUnavailable ?? []) {
    reasons.push(`Custom model ${JSON.stringify(publicModelId)} would be disabled: ${reason.replace(/\.$/u, '')}.`);
  }
  for (const { modelGroupId, customModel } of review.customRouterMembersLost ?? []) {
    reasons.push(`Custom router ${JSON.stringify(modelGroupId)} would lose its member custom model ${JSON.stringify(customModel)}.`);
  }
  for (const loss of review.scopedAccessLost ?? []) {
    reasons.push(`${loss.keyId === null ? 'An unnamed key' : `Key ${JSON.stringify(loss.keyId)}`} would lose access to ${loss.addresses.join(', ')}.`);
  }
  for (const keyId of review.scopedRoutersUncompared ?? []) {
    reasons.push(`Key ${JSON.stringify(keyId)} names a built-in router this gateway cannot compare with the stored catalogue, so it cannot check whether the key would lose it.`);
  }
  if (detachedRouters.length > 0) {
    const routers = new Map(((review.detachedPlan?.effective as { readonly routers?: readonly RouterReview[] } | undefined)?.routers ?? []).map((router) => [router.id, router]));
    for (const { modelGroupId, publicModelId } of detachedRouters) {
      const router = routers.get(modelGroupId);
      const name = `Router ${JSON.stringify(publicModelId)}`;
      if (router === undefined) reasons.push(`${name} is missing from the new catalogue's router plan.`);
      else if (router.status !== 'resolved') reasons.push(`${name} would not resolve${router.reason === undefined ? '' : ` (${router.reason})`}.`);
      else {
        const empty = (router.row?.clientDialects ?? []).filter((dialect) => dialect.candidates.length === 0).map((dialect) => dialect.clientDialectId);
        if ((router.row?.clientDialects ?? []).length === 0) reasons.push(`${name} would have no members.`);
        else if (empty.length > 0) reasons.push(`${name} would have no members on ${empty.join(', ')}.`);
      }
    }
  }
  return { verdict: reasons.length === 0 ? 'automatic' : 'review', reasons };
}

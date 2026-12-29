import { type ControlPrincipal, principalAllows, AccessApiError } from '../contract/index.js';
import { type BudgetSetting, type PolicyDocument, findWorkspace } from './document.js';
import { type EffectivePolicy, keyBudgetCeiling, effectivePolicy, assertTightensOnly } from './policy.js';
import { moneyText, type PolicyLayer, POLICY_FIELDS, DEFAULT_WORKSPACE_ID } from './model.js';

export function reads(principal: ControlPrincipal, permission: string, workspaceId: string | null): boolean {
  return principalAllows(principal, permission, workspaceId === null ? {} : { workspaceId });
}

/** A per-key default must fit the caps above it, on every write, not just issuance. */
export function assertKeyDefaultFits(setting: BudgetSetting | null, policy: EffectivePolicy, param: string): void {
  if (setting === null) return;
  const ceiling = keyBudgetCeiling(policy, setting.window);
  if (ceiling !== null && setting.limitNanoUsd > ceiling) {
    throw new AccessApiError('exceeds_policy', `${param} is above the most a key may be given in this ${setting.window} (${moneyText(ceiling)})`, { param });
  }
}

/**
 * The fields of a layer that a change writes: those `next` holds and
 * `previous` did not hold as they are. A layer is judged by these alone.
 */
export function writtenFields(previous: PolicyLayer | undefined, next: PolicyLayer): PolicyLayer {
  if (previous === undefined) return next;
  const written: { -readonly [K in keyof PolicyLayer]: PolicyLayer[K] } = {};
  for (const field of POLICY_FIELDS) {
    if (next[field] !== undefined && JSON.stringify(next[field]) !== JSON.stringify(previous[field])) Object.assign(written, { [field]: next[field] });
  }
  return written;
}

/**
 * A layer written by this change must tighten what is above it. Only what
 * the change writes is judged: each of a workspace's guardrail, rules and
 * per-key default on its own, and within a layer only the fields it changes.
 * An org that tightens past a workspace's existing guardrail, or a guardrail
 * that tightens past its existing rules, makes what is below redundant, not
 * wrong, and editing something else, a rate beside a list the guardrail has
 * since narrowed, must not be refused over it.
 */
export function assertChangesTighten(before: PolicyDocument, document: PolicyDocument): void {
  const org = effectivePolicy([{ source: 'org', layer: document.org.policy }]);
  if (JSON.stringify(before.org.keyBudgetDefault) !== JSON.stringify(document.org.keyBudgetDefault)) assertKeyDefaultFits(document.org.keyBudgetDefault, org, 'org.keyBudgetDefault');
  for (const workspace of document.workspaces) {
    if (workspace.status === 'archived') continue;
    const previous = findWorkspace(before, workspace.id);
    const written = (member: 'guardrail' | 'rules' | 'keyBudgetDefault') => previous === undefined || JSON.stringify(previous[member]) !== JSON.stringify(workspace[member]);
    const at = workspace.id === DEFAULT_WORKSPACE_ID ? 'workspaces.default' : `workspaces.${workspace.slug}`;
    if (written('guardrail')) assertTightensOnly(writtenFields(previous?.guardrail, workspace.guardrail), org, `${at}.guardrail`);
    if (written('rules')) {
      const withGuardrail = effectivePolicy([{ source: 'org', layer: document.org.policy }, { source: 'guardrail', layer: workspace.guardrail }]);
      assertTightensOnly(writtenFields(previous?.rules, workspace.rules), withGuardrail, `${at}.rules`);
    }
    if (written('keyBudgetDefault')) {
      const all = effectivePolicy([{ source: 'org', layer: document.org.policy }, { source: 'guardrail', layer: workspace.guardrail }, { source: 'rules', layer: workspace.rules }]);
      assertKeyDefaultFits(workspace.keyBudgetDefault, all, `${at}.keyBudgetDefault`);
    }
  }
}

/**
 * A policy file is checked entry by entry against what the applier holds: the
 * org's policy and every workspace's guardrail need `workspaces.manage`, a
 * workspace's rules its `workspace_rules.manage`, and its identity-provider
 * bindings its `idp_bindings.manage`. Nothing is applied unless all of it may be.
 */
export function assertMayApply(principal: ControlPrincipal, before: PolicyDocument, after: PolicyDocument): void {
  if (principal.kind === 'master') return;
  const need = (permission: string, workspaceId: string | null, path: string) => {
    if (!reads(principal, permission, workspaceId)) throw new AccessApiError('permission_denied', `${path} needs ${permission}`, { param: path, permission });
  };
  if (JSON.stringify(before.org) !== JSON.stringify(after.org)) need('workspaces.manage', null, 'org');
  for (const next of after.workspaces) {
    const previous = findWorkspace(before, next.id);
    const at = `workspaces.${next.slug}`;
    if (previous === undefined) {
      need('workspaces.manage', null, at);
      if (next.idpBindings.length > 0) need('idp_bindings.manage', next.id, `${at}.idpBindings`);
      continue;
    }
    const { rules: previousRules, idpBindings: previousBindings, ...previousRest } = previous;
    const { rules, idpBindings, ...rest } = next;
    if (JSON.stringify(previousRest) !== JSON.stringify(rest)) need('workspaces.manage', null, at);
    if (JSON.stringify(previousRules) !== JSON.stringify(rules)) need('workspace_rules.manage', next.id, `${at}.rules`);
    if (JSON.stringify(previousBindings) !== JSON.stringify(idpBindings)) need('idp_bindings.manage', next.id, `${at}.idpBindings`);
  }
  if (JSON.stringify(before.modelAccess) !== JSON.stringify(after.modelAccess)) need('workspaces.manage', null, 'modelAccess');
  if (JSON.stringify(before.providerAccess) !== JSON.stringify(after.providerAccess)) need('workspaces.manage', null, 'providerAccess');
}

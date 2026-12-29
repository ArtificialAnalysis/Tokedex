import type { StrategyTree } from '@tokedex/provider-configuration';

export interface AdminSourceEdit {
  readonly enabled?: boolean;
  readonly listed?: boolean;
  /**
   * The operator's order for the Group's providers. Its members follow
   * `providerOrder`; providers it leaves out keep their authored order after
   * those it names. Absent, the Group keeps the catalogue's routing.
   */
  readonly routing?: AdminSourceRouting;
}

/** The operator's provider order for one Group. */
export interface AdminSourceRouting {
  readonly providerOrder: readonly string[];
}

/** What an address serves: a reviewed source Group on its dialect, or an operator ModelGroup. */
export type AdminAddressTarget = { readonly sourceGroupId: string } | { readonly modelGroupId: string };

/**
 * One public model id on one dialect. `replaces` is the reviewed Group that held
 * the address when the entry was written, or null when none did, so a catalogue
 * update that moves or adds a reviewed holder stops the derivation instead of
 * silently changing what the address serves. A null target releases the address.
 */
export interface AdminAddressEntry {
  readonly target: AdminAddressTarget | null;
  readonly replaces: string | null;
  /** Overrides the target Group's own `listed` at this address only. */
  readonly listed?: boolean;
}

export interface AdminCatalogueMember {
  readonly providers?: readonly string[];
  /** The reviewed source Group this member serves on each dialect. */
  readonly sourceGroupIds: Readonly<Record<string, string>>;
  /** The benchmarked variant a quality strategy ranks this member by. */
  readonly rankingVariantId?: string;
}

/** A declared custom model, served through the operator tier on its own protocol only. */
export interface AdminCustomMember {
  readonly customModel: string;
}

export type AdminModelGroupMember = AdminCatalogueMember | AdminCustomMember;

export function isCustomMember(member: AdminModelGroupMember): member is AdminCustomMember {
  return 'customModel' in member;
}

/** An operator-authored ModelGroup: a ranked, fallible choice over reviewed Groups and declared custom models. */
export interface AdminModelGroup {
  /** Absent means all providers; a selected list only narrows member authority. */
  readonly providers?: readonly string[];
  readonly strategy: { readonly reviewed: { readonly modelGroupStrategyId: string; readonly modelGroupStrategyVersion: string } } | { readonly operator: string };
  /** Authored order is the ordered strategy's order and every tie-break. */
  readonly members: readonly AdminModelGroupMember[];
  readonly maxRequestNativeAttempts: number;
  /** An empty list routes by the strategy without ever moving to another member. */
  readonly fallbackEligibleFailureClasses: readonly string[];
  readonly enabled: boolean;
  readonly listed: boolean;
}

export interface AdminModelGroupEdit {
  readonly enabled?: boolean;
  readonly listed?: boolean;
}

/** Sparse operator intent over the installed reviewed catalogue. */
export interface AdminIntent {
  readonly sourceEdits: Readonly<Record<string, AdminSourceEdit>>;
  /** Keyed by dialect, then by public model id. */
  readonly addresses: Readonly<Record<string, Readonly<Record<string, AdminAddressEntry>>>>;
  /** Absent rather than empty, so intent without ModelGroups keeps its digests. */
  readonly modelGroups?: Readonly<Record<string, AdminModelGroup>>;
  readonly modelGroupStrategies?: Readonly<Record<string, StrategyTree>>;
  /** Enable or list the reviewed ModelGroups; nothing else about them is editable. */
  readonly modelGroupEdits?: Readonly<Record<string, AdminModelGroupEdit>>;
}

export type AdminAddressOrigin = 'reviewed' | 'repointed' | 'released' | 'added';

/** One effective public address, as the derivation serves it. */
export interface AdminAddressRow {
  readonly clientDialectId: string;
  readonly address: string;
  /** The compiled Group or ModelGroup id. It belongs to the address, so a re-point keeps it. */
  readonly groupId: string;
  /** The reviewed Group or ModelGroup whose own address this is, if any. */
  readonly reviewedHolder: string | null;
  /** The reviewed Group serving the address; null when it is released or serves a ModelGroup. */
  readonly sourceGroupId: string | null;
  /** The ModelGroup serving the address, reviewed or operator-authored. */
  readonly modelGroupId?: string;
  readonly origin: AdminAddressOrigin;
  readonly listed?: boolean;
}

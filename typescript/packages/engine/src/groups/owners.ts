import type { CompiledPublicGroup } from './approved-groups.js';

/** The one other configuration, always of another tenant, whose Groups a configuration's routers may use. */
export interface ForeignSide<Part> {
  readonly owner: Part;
  readonly tenantId: string;
  readonly groups: ReadonlySet<CompiledPublicGroup>;
}

/**
 * Which side serves each Group a configuration can reach: its own, or for a
 * router's foreign candidate, the configuration that admitted that Group.
 * `Part` is one piece of a configuration, so whoever holds this can reach the
 * owner's same piece and nothing else of the owner's.
 */
export class Owners<Part> {
  readonly #self: Part;
  readonly #foreign: ForeignSide<Part> | undefined;

  constructor(self: Part, foreign: ForeignSide<Part> | undefined) {
    this.#self = self;
    this.#foreign = foreign;
  }

  /** The same sides, each cut down to one of its pieces. */
  map<Piece>(piece: (side: Part) => Piece): Owners<Piece> {
    return new Owners(piece(this.#self), this.#foreign === undefined ? undefined : { ...this.#foreign, owner: piece(this.#foreign.owner) });
  }

  ofGroup(group: CompiledPublicGroup): Part { return this.#foreign?.groups.has(group) === true ? this.#foreign.owner : this.#self; }

  ofTenant(tenantId: string): Part { return this.#foreign?.tenantId === tenantId ? this.#foreign.owner : this.#self; }

  isForeign(group: CompiledPublicGroup): boolean { return this.#foreign?.groups.has(group) === true; }

  foreignGroups(): readonly CompiledPublicGroup[] { return [...this.#foreign?.groups ?? []]; }
}

import type {
  CompiledAuthorityDocument,
  SlugBinding,
  SlugSource,
} from "../targets/slug-bindings.ts";
import type { MatrixCell, MatrixContract } from "../matrix/cells.ts";
import type { ContinuationLossShard } from "../matrix/continuation-loss-cells.ts";
import type { CellRecord, ParityException } from "./policy-records.ts";
import type { FidelityRule } from "../matrix/expected-error-rules.ts";
import type { TargetKind } from "../targets/types.ts";

export type Disposition = {
  classification: string;
  outcome: string;
  green: boolean;
  /**
   * The fallback recordings the row records, each as fixture, requested
   * model and served model, sorted; a legacy row keeps its outcome.
   */
  replay_fallback?: readonly string[];
  /** What an expected refusal refused (see refusalSignature in run-shared). */
  refusal?: string;
  /**
   * A compiled strict cell its target refused with no deployment answering,
   * as the cell's own proxy recorded it (see refusedUnserved).
   */
  refused_unserved?: true;
};
export type Families = ReadonlyMap<string, ReadonlySet<string>>;
export type Scope = {
  authority: CompiledAuthorityDocument | undefined;
  bindings: ReadonlyMap<string, SlugBinding>;
  cellIds: readonly string[];
  cells: readonly MatrixCell[];
  exchangeRange: { plannedMin: number; max: number };
  clientRequestCeiling: number;
  families: Families;
  readonly pinnedCells: readonly CellRecord[];
  readonly parityExceptions: readonly ParityException[];
  readonly fidelityRules: readonly FidelityRule[];
  gate: boolean;
  /** A live record run's excluded slugs, and the cells it leaves unrun for them. */
  liveExcludedSlugs: readonly string[];
  liveExcludedCells: readonly MatrixCell[];
  matrixContract: MatrixContract;
  matrixHash: string;
  name: string;
  shard?: ContinuationLossShard;
  nameFilter: string;
  /** Whether the run executes the audited pins it holds, report-only. */
  /** Cells that run and leave rows while nothing gates on them. */
  /** Slugs a record scope binds to one member model's own Groups. */
  memberBindings: Readonly<Record<string, string>>;
  /**
   * For a cell fixture key with known request controls, the members of its
   * Group that admit them (see member-admission.ts); keyed by admissionKey.
   */
  memberAdmissions?: ReadonlyMap<string, ReadonlySet<string>>;
  /** The reasoning effort the scope was resolved at; its run's clients send it. */
  reasoningEffort?: string;
  /** A host-record scope's own host: the only host it records. */
  recordHosts?: readonly string[];
  /**
   * The members this scope's provider-pinned cells make replay-ready (see
   * replayUnready): a session over the scope gives them their slots and a
   * placeholder credential, and only the pinned cells reach them.
   */
  replayReady?: ReadonlySet<string>;
  /** A record scope's per-scenario client-request budgets, lower than the defaults. */
  requestBudgets: Readonly<Record<string, number>>;
  /**
   * An approved record scope's per-request bounds: every forwarded body's
   * output cap and its final UTF-8 JSON size. They make each cell's worst
   * case computable, which admits agent cells.
   */
  recordBounds?: {
    maxOutputTokens: number;
    maxRequestBytes: number;
    /**
     * Each native request's most calls of each hosted tool type. A request
     * carrying one is held at its deployment's context window and max output
     * plus these calls' fees. An answer over the cap stops the whole gate,
     * refusing every later forward; the calls that answer made are billed.
     */
    hostedCalls?: Readonly<Record<string, number>>;
  };
  reportOnly: ReadonlySet<string>;
  slugSource: SlugSource;
  targetKind: TargetKind;
};
export type ReplayFallback = {
  fixture: string;
  requested_model: string;
  served_model: string | null;
};
export type SuiteAttempt = {
  green: boolean;
  runDirectory: string;
  started: boolean;
};
export type TargetRestart = { classification: string; abandoned_run?: string };
export type ResponsePart = {
  type?: string;
  text?: string;
  thought?: boolean;
  content?: ResponsePart[];
  functionCall?: unknown;
};
export type FixtureBody = {
  raw?: string;
  output?: ResponsePart[];
  // Chat content is a string, or a chunk list (thinking, then text) on hosts that return reasoning in content.
  choices?: {
    message?: { content?: string | ResponsePart[]; tool_calls?: unknown[] };
  }[];
  content?: ResponsePart[];
  candidates?: { content?: { parts?: ResponsePart[] } }[];
};
export type ProxyRecord = {
  response_status: number;
  request_model: string;
  provider?: string;
  wire?: string;
  scenario: string;
  request_body: unknown;
  sent_request_body?: unknown;
  response_body: FixtureBody;
};
export {};

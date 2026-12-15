import type {
  createCompiledGatewayDepsFromStore,
  createInstalledCompiledGatewayAuthority,
} from "./compiled-gateway-dist.ts";
import type { CompiledClientProfile } from "@tokedex/engine";
import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import type { ImageFact } from "../clients/compiled-client-review-witness.ts";
import type { AgentCharge } from "../run/agent-cost.ts";
import type { AgentProviderWire } from "../run/agent-provider-wire.ts";

export type TargetKind =
  | "worker"
  | "gateway"
  | "gateway-compiled"
  | "worker-compiled"
  | "compiled-client";
export type TargetOptions = {
  agentWire?: AgentProviderWire;
  /** Local recorder request boundary; absent from ordinary targets. */
  captureRequest?: (
    request: Request,
    next: () => Promise<Response>,
  ) => Promise<Response>;
  /** Read-only lifecycle observation; never changes compiled routing. */
  captureObserver?: NonNullable<
    ReturnType<
      typeof createCompiledGatewayDepsFromStore
    >["compiled"]["ports"]["observer"]
  >;
  /** Called with every request the local gateway logs. */
  onRequest?: NonNullable<
    Parameters<typeof createCompiledGatewayDepsFromStore>[0]["logger"]
  >;
  /** One terminal provider attempt, including calls without a price or usage. */
  onCost?: (charge: AgentCharge) => void;
  /** Internal, proxy-only proof projection; not a client routing option. */
  memberProof?: {
    expected: CatalogueRuntime;
    deploymentId: string;
    dialect: string;
    groupId?: string;
    installed?: ReturnType<typeof createInstalledCompiledGatewayAuthority>;
  };
  providerProxyOrigin?: string;
  /** Record runs only: the hosts whose deployments get a credential. */
  credentialHosts?: readonly string[];
  /** Live agent checks scope credential discovery before building the model list. */
  liveProvider?: string;
  /** Offline coding proofs: only these deployments may serve, with native wire identity sent to the loopback fixture. */
  isolatedReplayDeployments?: ReadonlySet<string>;
  /**
   * Proxy runs only: replay-unready members a session's provider-pinned
   * cells reach, which get their slots and a placeholder credential.
   */
  replayReady?: ReadonlySet<string>;
  live?: boolean;
  commitSha?: string;
  port?: number;
  environment?: NodeJS.ProcessEnv;
  reuseLocalState?: boolean;
  /** Isolated, serial continuation lifecycle fixture; replay only. */
  continuationLoss?: boolean;
  directGroups?: boolean;
  /**
   * The provider proxy only replays fixtures, so a POST the dev proxy resends
   * after a dropped connection cannot spend a provider call twice.
   */
  replayOnly?: boolean;
  /** Put each deployment's id in its provider URL, for fault runs. */
  tagDeployments?: boolean;
  /**
   * Where a compiled target appends the ModelGroup admissions its gateway logs,
   * for the suite to narrow predicted replay fallbacks with.
   */
  admissionLogPath?: string;
  routeId?: string;
  client?: string;
  fixtureDiffPath?: string;
  fixtureDiffSha256?: string;
  fixtureImagePath?: string;
  fixtureImage?: ImageFact;
  reviewProfile?: string;
};
export type Target = {
  kind: string;
  baseUrl: string;
  bearer: string;
  expectedReleaseEnvironment: string;
  providerMode: string;
  stop: () => Promise<void>;
  continuationControlUrl?: string;
  modelDiscoveryGrants?: readonly string[];
  continuationEvidence?: () => Promise<unknown>;
  /** What the local gateway lists for a model on one API. */
  clientProfile?: (
    model: string,
    clientDialectId: string,
  ) => CompiledClientProfile | undefined;
  unexpectedExitDetected?: Promise<unknown>;
  unexpectedExitClassification?: () => Promise<string | undefined>;
  /** POSTs the local Worker's dev proxy resent after a dropped socket so far. */
  proxyPostRetries?: () => number;
};
export {};

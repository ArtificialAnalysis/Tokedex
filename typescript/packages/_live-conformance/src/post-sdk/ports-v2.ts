import type { CallReservation } from "../framework/call-budget.js";
import type { PostSdkCaseBindingV2 } from "./binding-v2.js";

export interface PortBindingV2 {
  /** Rich cohorts may bind a separate sealed executor per ordered case. */
  readonly caseId?: string;
  readonly implementationId: string;
  readonly revision: string;
  readonly implementationClosureDigest: string;
  readonly compiledConfigurationDigest: string;
  readonly compiledConfigurationRevision: string;
  readonly groupId: string;
  readonly groupAuthorityDigest: string;
}

export interface PrerequisitePermitV2 {
  readonly opaque: unique symbol;
}
export interface PrerequisitePortV2 {
  readonly binding: Readonly<PortBindingV2>;
  acquire(
    caseBinding: PostSdkCaseBindingV2,
    reservation: CallReservation,
  ): PrerequisitePermitV2 | undefined;
  release?(caseBinding: PostSdkCaseBindingV2, reservation: CallReservation): void;
}
export interface NativeTransportPortV2 {
  readonly binding: Readonly<PortBindingV2>;
  dispatch(input: {
    readonly signal: AbortSignal;
    readonly caseBinding: PostSdkCaseBindingV2;
    readonly reservation: CallReservation;
    readonly permit: PrerequisitePermitV2;
  }): Promise<Response>;
}
export interface PreparedExecutorPortV2 {
  readonly binding: Readonly<PortBindingV2>;
  execute(input: {
    readonly signal: AbortSignal;
    readonly caseBinding: PostSdkCaseBindingV2;
    readonly reservation: CallReservation;
    readonly observeAdaptiveCoverage?: (observation: unknown) => void;
    readonly resolvePrerequisite: () => PrerequisitePermitV2;
    readonly nativeTransport: () => Promise<Response>;
    /** Present only for the sealed one-case diagnostic reservation. */
    readonly observeDiagnostic?: (observation: unknown) => void;
  }): Promise<"continue" | "passed">;
}
export class ResponseMalformedV2 extends Error {}

const prerequisites = new WeakSet<object>();
const transports = new WeakSet<object>();
const executors = new WeakSet<object>();
const permits = new WeakSet<object>();
const spentPermits = new WeakSet<object>();
const permitClaims = new WeakMap<
  object,
  Readonly<{
    readonly caseId: string;
    readonly callId: string;
    readonly implementationClosureDigest: string;
  }>
>();

export function createPrerequisitePortV2(input: {
  readonly binding: PortBindingV2;
  readonly acquire: (caseBinding: PostSdkCaseBindingV2, reservation: CallReservation) => boolean;
  readonly release?: (caseBinding: PostSdkCaseBindingV2, reservation: CallReservation) => void;
}): PrerequisitePortV2 {
  const port = Object.freeze({
    binding: Object.freeze({ ...input.binding }),
    acquire(
      caseBinding: PostSdkCaseBindingV2,
      reservation: CallReservation,
    ): PrerequisitePermitV2 | undefined {
      if (!input.acquire(caseBinding, reservation)) return undefined;
      const permit = Object.freeze({});
      permits.add(permit);
      permitClaims.set(
        permit,
        Object.freeze({
          caseId: caseBinding.authority.scenario.caseId,
          callId: reservation.callId,
          implementationClosureDigest:
            input.binding.implementationClosureDigest,
        }),
      );
      return permit as PrerequisitePermitV2;
    },
    ...(input.release === undefined ? {} : { release: input.release }),
  });
  prerequisites.add(port);
  return port;
}

export function createNativeTransportPortV2(
  input: NativeTransportPortV2,
): NativeTransportPortV2 {
  const port = Object.freeze({
    binding: Object.freeze({ ...input.binding }),
    dispatch: input.dispatch,
  });
  transports.add(port);
  return port;
}

/** Only a controller-consumed permit may arm a provider-facing fetch bridge. */
export function validateConsumedPrerequisitePermitV2(
  input: unknown,
): PrerequisitePermitV2 {
  if (
    input === null ||
    typeof input !== "object" ||
    !permits.has(input) ||
    !spentPermits.has(input)
  ) {
    throw new Error("controller-consumed prerequisite permit required");
  }
  return input as PrerequisitePermitV2;
}

export function createPreparedExecutorPortV2(
  input: PreparedExecutorPortV2,
): PreparedExecutorPortV2 {
  const port = Object.freeze({
    binding: Object.freeze({ ...input.binding }),
    execute: input.execute,
  });
  executors.add(port);
  return port;
}

export function consumePrerequisitePermitV2(
  input: unknown,
  expected: {
    readonly caseBinding: PostSdkCaseBindingV2;
    readonly reservation: CallReservation;
  },
): PrerequisitePermitV2 {
  if (
    input === null ||
    typeof input !== "object" ||
    !permits.has(input) ||
    spentPermits.has(input)
  ) {
    throw new Error("controller-issued unspent prerequisite permit required");
  }
  const claim = permitClaims.get(input);
  if (
    claim === undefined ||
    claim.caseId !== expected.caseBinding.authority.scenario.caseId ||
    claim.callId !== expected.reservation.callId ||
    claim.implementationClosureDigest !==
      expected.caseBinding.authority.implementationClosureDigest
  ) {
    throw new Error(
      "prerequisite permit does not bind this reservation and executor closure",
    );
  }
  spentPermits.add(input);
  return input as PrerequisitePermitV2;
}

export function validatePrerequisitePortV2(input: unknown): PrerequisitePortV2 {
  if (input === null || typeof input !== "object" || !prerequisites.has(input))
    throw new Error("trusted prerequisite port required");
  return input as PrerequisitePortV2;
}
export function validateNativeTransportPortV2(
  input: unknown,
): NativeTransportPortV2 {
  if (input === null || typeof input !== "object" || !transports.has(input))
    throw new Error("trusted native transport port required");
  return input as NativeTransportPortV2;
}
export function validatePreparedExecutorPortV2(
  input: unknown,
): PreparedExecutorPortV2 {
  if (input === null || typeof input !== "object" || !executors.has(input))
    throw new Error("trusted response executor port required");
  return input as PreparedExecutorPortV2;
}

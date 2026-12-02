import type { CompiledProviderConfiguration, UpstreamCapabilityAuthority } from "@tokedex/provider-configuration";
import type { PostSdkCaseBindingV2 } from "./binding-v2.js";
import { resolveSealedCaseAuthorityV2 } from "./sealed-case-authority-v2.js";
import {
  createNativeTransportPortV2,
  createPreparedExecutorPortV2,
  validateConsumedPrerequisitePermitV2,
  type NativeTransportPortV2,
  type PortBindingV2,
  type PreparedExecutorPortV2,
} from "./ports-v2.js";
import type { CallReservation } from "../framework/call-budget.js";
import type { ProviderClient } from "@tokedex/core";
import { resolveTenantEndpoint, type SlotReference } from '@tokedex/provider-configuration/tenant-slots';

/** Trusted composition owns SDK construction and its single lazy credential closure. */
export type ProviderExecutionV2 =
  | Readonly<{
      readonly mode: "consumed-sdk";
      readonly createProvider: (input: {
        readonly signal: AbortSignal;
        readonly fetchImpl: typeof fetch;
        readonly reservation: CallReservation;
      }) => ProviderClient;
      readonly execute: (input: {
        readonly provider: ProviderClient;
        readonly signal: AbortSignal;
        readonly caseBinding: PostSdkCaseBindingV2;
        readonly reservation: CallReservation;
        readonly observeAdaptiveCoverage?: (observation: unknown) => void;
      }) => Promise<"continue" | "passed">;
    }>
  | Readonly<{
      /**
       * Some rich contracts are admitted and projected by the compiled Engine
       * before the trusted adapter constructs its consumed SDK client.  They use
       * the same one-final-fetch boundary, without downgrading the request into a
       * flat ProviderClient chat call.
       */
      readonly mode: "compiled-engine";
      readonly executeCompiled: (input: {
        readonly fetchImpl: typeof fetch;
        readonly signal: AbortSignal;
        readonly caseBinding: PostSdkCaseBindingV2;
        readonly reservation: CallReservation;
        readonly observeAdaptiveCoverage?: (observation: unknown) => void;
        readonly observeDiagnostic?: (observation: unknown) => void;
      }) => Promise<"continue" | "passed">;
    }>;

export interface ControlledProviderExecutionV2 {
  readonly resolveSlot?: (reference: SlotReference) => string | undefined;
  readonly capabilityAuthority?: UpstreamCapabilityAuthority;
  readonly compiled: CompiledProviderConfiguration;
  readonly caseBinding: PostSdkCaseBindingV2;
  readonly binding: PortBindingV2;
  readonly execution: ProviderExecutionV2;
  readonly rawFetch: typeof fetch;
  /** Scenario/trusted-adapter assertion for method, path, and model addressing. */
  readonly assertNativeRequest: (request: Request) => void | Promise<void>;
}

export interface ControlledProviderExecutionPortsV2 {
  readonly transport: NativeTransportPortV2;
  readonly executor: PreparedExecutorPortV2;
}

interface State {
  request: Request | undefined;
  invocation: object | undefined;
  fetchCalls: number;
}

function assertExactExecutionMode(execution: ProviderExecutionV2): void {
  const value = execution as Record<string, unknown>;
  const consumed =
    value.mode === "consumed-sdk" &&
    typeof value.createProvider === "function" &&
    typeof value.execute === "function" &&
    value.executeCompiled === undefined;
  const compiled =
    value.mode === "compiled-engine" &&
    typeof value.executeCompiled === "function" &&
    value.createProvider === undefined &&
    value.execute === undefined;
  if (!consumed && !compiled)
    throw new Error(
      "controlled provider execution requires exactly one sealed execution mode",
    );
}

function exactTarget(input: ControlledProviderExecutionV2): {
  readonly origin: string;
} {
  const { deployment } = resolveSealedCaseAuthorityV2(
    input,
    "controlled provider execution does not match sealed compiled authority",
    input.capabilityAuthority,
  );
  return Object.freeze({
    origin: new URL(resolveTenantEndpoint(deployment.providerApiOrigin, deployment.slots, deployment.slotResolverRefs, input.resolveSlot).origin).origin,
  });
}

/**
 * The SDK runs in the prepared executor. Its final fetch callback validates and
 * captures the exact native wire request, then enters the controller-counted
 * raw transport. The credential prerequisite is acquired only after this
 * callback has validated the final request, immediately before raw transport.
 * Therefore SDK/encoding/assertion failures are terminal 1/0/0 outcomes and
 * never read or retain a credential.
 */
export function createControlledProviderExecutionPortsV2(
  input: ControlledProviderExecutionV2,
): ControlledProviderExecutionPortsV2 {
  assertExactExecutionMode(input.execution);
  const target = exactTarget(input);
  const state: State = {
    request: undefined,
    invocation: undefined,
    fetchCalls: 0,
  };
  const transport = createNativeTransportPortV2({
    binding: input.binding,
    async dispatch({
      signal,
      caseBinding,
      reservation,
      permit,
    }): Promise<Response> {
      validateConsumedPrerequisitePermitV2(permit);
      const request = state.request;
      if (
        request === undefined ||
        state.invocation === undefined ||
        state.fetchCalls !== 1 ||
        caseBinding !== input.caseBinding ||
        reservation.caseId !== caseBinding.authority.scenario.caseId ||
        reservation.providerId !==
          caseBinding.authority.scenario.route.providerId
      )
        throw new Error(
          "raw provider transport lacks one bound final SDK request",
        );
      try {
        return await input.rawFetch(request, { signal });
      } finally {
        state.request = undefined;
      }
    },
  });
  const executor = createPreparedExecutorPortV2({
    binding: input.binding,
    async execute({
      signal,
      caseBinding,
      reservation,
      resolvePrerequisite,
      nativeTransport,
      observeDiagnostic,
      observeAdaptiveCoverage,
    }): Promise<"continue" | "passed"> {
      if (caseBinding !== input.caseBinding || state.invocation !== undefined)
        throw new Error("controlled SDK executor is not bound to this case");
      const invocation = Object.freeze({});
      state.invocation = invocation;
      const assertActiveInvocation = (): void => {
        if (state.invocation !== invocation || signal.aborted)
          throw new Error("controlled provider callback invocation is no longer active");
      };
      state.fetchCalls = 0;
      try {
        const fetchImpl: typeof fetch = async (request, init) => {
          assertActiveInvocation();
          state.fetchCalls += 1;
          if (state.fetchCalls !== 1)
            throw new Error(
              "controlled provider execution permits exactly one final SDK fetch",
            );
          const finalRequest = new Request(request, {
            ...init,
            redirect: "error",
          });
          if (new URL(finalRequest.url).origin !== target.origin)
            throw new Error(
              "controlled provider execution rejected an unsealed provider origin",
            );
          await input.assertNativeRequest(finalRequest);
          assertActiveInvocation();
          // Acquire the credential only once the SDK has constructed and the
          // trusted composition has accepted its one final native request.
          resolvePrerequisite();
          state.request = finalRequest;
          return nativeTransport();
        };
        const outcome =
          input.execution.mode === "consumed-sdk"
            ? await input.execution.execute({
                provider: input.execution.createProvider({ fetchImpl, reservation, signal }),
                signal,
                caseBinding,
                reservation,
                ...(observeAdaptiveCoverage === undefined ? {} : { observeAdaptiveCoverage }),
              })
            : await input.execution.executeCompiled({
                fetchImpl,
                signal,
                caseBinding,
                reservation,
                ...(observeAdaptiveCoverage === undefined ? {} : { observeAdaptiveCoverage }),
                ...(observeDiagnostic === undefined ? {} : { observeDiagnostic }),
              });
        if (state.fetchCalls !== 1)
          throw new Error(
            "provider execution did not make exactly one final SDK fetch",
          );
        return outcome;
      } finally {
        state.request = undefined;
        state.invocation = undefined;
      }
    },
  });
  return Object.freeze({ transport, executor });
}

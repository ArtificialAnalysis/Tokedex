import type { CanonicalResponseRequest } from './request.js';

/** Client dialect and request contract a native-preserved request belongs to. */
export interface NativeRequestAssociation {
  /** Id of the client dialect the request arrived in. */
  readonly clientDialectId: string;
  /** Id of the compiled request contract the request was admitted under. */
  readonly requestContractId: string;
}

/** Record that a request's native form is preserved for a compiled operation. */
export interface NativeRequestPreservationMarker {
  /** Dialect and contract the preservation is tied to. */
  readonly association: NativeRequestAssociation;
  /** Public model the caller named when the request was admitted. */
  readonly publicModel: string;
}

const markerByCapability = new WeakMap<object, NativeRequestPreservationMarker>();
interface NativeRequestPreservationPermit {
  readonly capability: object;
  readonly association: NativeRequestAssociation;
  readonly request: CanonicalResponseRequest;
  readonly upstreamModel: string;
}
const permitByValue = new WeakMap<object, NativeRequestPreservationPermit>();
const capabilityOnRequest = Symbol('native-request-preservation');

/** Attaches a preservation marker to a request and returns the capability that identifies it. */
export function issueNativeRequestPreservationMarker(
  request: CanonicalResponseRequest,
  marker: NativeRequestPreservationMarker,
): object {
  const capability = Object.freeze({});
  markerByCapability.set(capability, Object.freeze({ ...marker, association: Object.freeze({ ...marker.association }) }));
  Object.defineProperty(request, capabilityOnRequest, { value: capability, enumerable: true });
  return capability;
}

/** Capability attached to the request, or undefined when it has none or the marker is unknown. */
export function nativeRequestPreservationCapability(request: CanonicalResponseRequest): object | undefined {
  const capability = (request as { readonly [capabilityOnRequest]?: object })[capabilityOnRequest];
  return capability === undefined || !markerByCapability.has(capability) ? undefined : capability;
}

/** Internal compiled-execution permit; it carries no request bytes or JSON. */
export function issueNativeRequestPreservationPermit(
  request: CanonicalResponseRequest,
  association: NativeRequestAssociation,
): object {
  const capability = nativeRequestPreservationCapability(request);
  if (capability === undefined) throw new Error('cannot permit a request without native preservation');
  const marker = markerByCapability.get(capability);
  if (marker === undefined || JSON.stringify(marker.association) !== JSON.stringify(association)) {
    throw new Error('cannot permit native preservation for another compiled operation');
  }
  const permit = Object.freeze({});
  permitByValue.set(permit, Object.freeze({
    capability,
    association: Object.freeze({ ...association }),
    request,
    upstreamModel: request.model,
  }));
  return permit;
}

/** Ends the permit's validity when its provider invocation returns or is cancelled. */
export function revokeNativeRequestPreservationPermit(permit: object): void {
  permitByValue.delete(permit);
}

/** Throws unless the permit was issued for this exact request, upstream model and association. */
export function assertNativeRequestPreservationPermit(
  request: CanonicalResponseRequest,
  permit: object | undefined,
  association: NativeRequestAssociation,
): void {
  const capability = nativeRequestPreservationCapability(request);
  const granted = permit === undefined ? undefined : permitByValue.get(permit);
  if (
    capability === undefined
    || granted === undefined
    || granted.capability !== capability
    || granted.request !== request
    || granted.upstreamModel !== request.model
    || JSON.stringify(granted.association) !== JSON.stringify(association)
  ) {
    throw new Error('native request preservation requires an admitted compiled permit');
  }
}

/** Preservation marker for the request, or undefined when it was not admitted for preservation. */
export function nativeRequestPreservation(request: CanonicalResponseRequest): NativeRequestPreservationMarker | undefined {
  const capability = nativeRequestPreservationCapability(request);
  return capability === undefined ? undefined : markerByCapability.get(capability);
}

/** Throws unless the request carries a marker matching the association and, when given, the public model. */
export function assertNativeRequestPreservation(
  request: CanonicalResponseRequest,
  association: NativeRequestAssociation,
  publicModel?: string,
): void {
  const state = nativeRequestPreservation(request);
  if (state === undefined || (publicModel !== undefined && state.publicModel !== publicModel) || JSON.stringify(state.association) !== JSON.stringify(association)) {
    throw new Error('native request preservation capability is not admitted for this compiled operation');
  }
}

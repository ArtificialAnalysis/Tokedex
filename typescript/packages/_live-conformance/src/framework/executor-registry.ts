import {
  assertSecretFreeArtifact,
  canonicalJson,
  type JsonValue,
} from '@tokedex/provider-configuration';
import type { CallReservation } from './call-budget.js';
import { ControlRejection } from './control-error.js';
import { validateExecutionContractDefinition } from './scenario-contract-registry.js';
import type {
  ExecutionContractDefinition,
  ScenarioCaseAuthority,
} from './types.js';

export interface ScenarioExecutionRequest {
  readonly authority: ScenarioCaseAuthority;
  readonly runId: string;
  readonly callNumber: number;
  readonly reservation: CallReservation;
  readonly signal: AbortSignal;
}

export interface ScenarioExecutor {
  execute(request: ScenarioExecutionRequest): Promise<unknown>;
}

export interface ScenarioExecutorBinding {
  readonly executionContract: ExecutionContractDefinition;
  readonly executor: ScenarioExecutor;
}

declare const scenarioExecutorRegistryBrand: unique symbol;
export interface ScenarioExecutorRegistry {
  readonly [scenarioExecutorRegistryBrand]: true;
}

interface InstalledBinding {
  readonly executionContract: ExecutionContractDefinition;
  readonly execute: ScenarioExecutor['execute'];
}

interface RegistryState {
  readonly bindings: readonly InstalledBinding[];
  readonly byKey: ReadonlyMap<string, InstalledBinding>;
}

interface CapturedInstalledBinding {
  readonly installed: InstalledBinding;
  readonly key: string;
}

const registryStates = new WeakMap<object, RegistryState>();
const intrinsicApply = Reflect.apply;
const intrinsicArrayIsArray = Array.isArray;
const intrinsicFreeze = Object.freeze;
const intrinsicGet = Reflect.get;
const intrinsicGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const intrinsicHasOwn = Object.hasOwn;
const intrinsicObjectIs = Object.is;
const intrinsicOwnKeys = Reflect.ownKeys;
const intrinsicMapGet = Map.prototype.get;
const intrinsicMapSet = Map.prototype.set;

type DescriptorSnapshot = Readonly<Record<PropertyKey, PropertyDescriptor>>;

interface ValueSnapshot<T> {
  readonly value: T;
  assertUnchanged(): void;
}

interface StrictObjectCapture {
  read(field: string): unknown;
  assertUnchanged(): void;
}

function descriptorsOf(input: object): DescriptorSnapshot {
  return intrinsicGetOwnPropertyDescriptors(input) as DescriptorSnapshot;
}

function sameDescriptor(left: PropertyDescriptor, right: PropertyDescriptor): boolean {
  return (
    left.configurable === right.configurable &&
    left.enumerable === right.enumerable &&
    left.get === right.get &&
    left.set === right.set &&
    left.writable === right.writable &&
    intrinsicObjectIs(left.value, right.value)
  );
}

function assertDescriptorSnapshotUnchanged(
  input: object,
  snapshot: DescriptorSnapshot,
  label: string,
): void {
  const current = descriptorsOf(input);
  const expectedKeys = intrinsicOwnKeys(snapshot);
  const currentKeys = intrinsicOwnKeys(current);
  if (expectedKeys.length !== currentKeys.length) throw new Error(`${label} mutated during construction`);
  for (let index = 0; index < expectedKeys.length; index += 1) {
    const key = expectedKeys[index]!;
    const expected = snapshot[key];
    const actual = current[key];
    if (expected === undefined || actual === undefined || !sameDescriptor(expected, actual)) {
      throw new Error(`${label} mutated during construction`);
    }
  }
}

function descriptorValue(
  descriptor: PropertyDescriptor,
  receiver: object,
): unknown {
  if (intrinsicHasOwn(descriptor, 'value')) return descriptor.value;
  if (descriptor.get === undefined) return undefined;
  return intrinsicApply(descriptor.get, receiver, []);
}

function scalarSnapshot<T>(value: T): ValueSnapshot<T> {
  return { value, assertUnchanged: () => undefined };
}

function snapshotDenseArray<T>(
  input: unknown,
  label: string,
  snapshotElement: (value: unknown, index: number) => ValueSnapshot<T>,
): ValueSnapshot<readonly T[]> {
  if (!intrinsicArrayIsArray(input)) throw new Error(`${label} must be an array`);
  const descriptors = descriptorsOf(input);
  const lengthDescriptor = descriptors.length;
  if (
    lengthDescriptor === undefined ||
    !intrinsicHasOwn(lengthDescriptor, 'value') ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    throw new Error(`${label} has an invalid length`);
  }
  const length = lengthDescriptor.value;
  const keys = intrinsicOwnKeys(descriptors);
  if (keys.length !== length + 1) throw new Error(`${label} must be dense and contain no extra entries`);
  const values: T[] = [];
  const elementSnapshots: Array<ValueSnapshot<T>> = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined) throw new Error(`${label} must be dense and contain no extra entries`);
    const elementSnapshot = snapshotElement(descriptorValue(descriptor, input), index);
    values[index] = elementSnapshot.value;
    elementSnapshots[index] = elementSnapshot;
  }
  const assertUnchanged = (): void => {
    for (let index = 0; index < elementSnapshots.length; index += 1) {
      elementSnapshots[index]!.assertUnchanged();
    }
    assertDescriptorSnapshotUnchanged(input, descriptors, label);
  };
  assertUnchanged();
  return { value: intrinsicFreeze(values), assertUnchanged };
}

function captureStrictObject(
  input: unknown,
  fields: readonly string[],
  label: string,
): StrictObjectCapture {
  if (input === null || typeof input !== 'object' || intrinsicArrayIsArray(input)) {
    throw new Error(`${label} must be an object`);
  }
  const descriptors = descriptorsOf(input);
  const keys = intrinsicOwnKeys(descriptors);
  if (keys.length !== fields.length) {
    throw new Error(`${label} contains missing or extra fields`);
  }
  for (let index = 0; index < fields.length; index += 1) {
    if (!intrinsicHasOwn(descriptors, fields[index]!)) {
      throw new Error(`${label} contains missing or extra fields`);
    }
  }
  let nextFieldIndex = 0;
  return {
    read: (field: string): unknown => {
      if (fields[nextFieldIndex] !== field) {
        throw new Error(`${label} fields must be read exactly once in order`);
      }
      nextFieldIndex += 1;
      return descriptorValue(descriptors[field]!, input);
    },
    assertUnchanged: () => {
      if (nextFieldIndex !== fields.length) {
        throw new Error(`${label} fields must be read exactly once in order`);
      }
      assertDescriptorSnapshotUnchanged(input, descriptors, label);
    },
  };
}

function snapshotStringArray(input: unknown, label: string): ValueSnapshot<readonly unknown[]> {
  return snapshotDenseArray(input, label, (value) => scalarSnapshot(value));
}

function snapshotPredicateDefinition(input: unknown): ValueSnapshot<{
  readonly evidencePredicateId: unknown;
  readonly requiredEvidencePredicateIds: readonly unknown[];
}> {
  const definition = captureStrictObject(input, [
    'evidencePredicateId',
    'requiredEvidencePredicateIds',
  ], 'Evidence predicate definition');
  const evidencePredicateId = definition.read('evidencePredicateId');
  const dependencies = snapshotStringArray(
    definition.read('requiredEvidencePredicateIds'),
    'Required evidence predicate IDs',
  );
  const assertUnchanged = (): void => {
    dependencies.assertUnchanged();
    definition.assertUnchanged();
  };
  assertUnchanged();
  return {
    value: {
      evidencePredicateId,
      requiredEvidencePredicateIds: dependencies.value,
    },
    assertUnchanged,
  };
}

function snapshotExecutionContract(
  input: unknown,
): ValueSnapshot<ExecutionContractDefinition> {
  const contract = captureStrictObject(input, [
    'executorContractId',
    'executorContractRevision',
    'implementationClosureDigest',
    'supportedEvidencePredicateIds',
    'evidencePredicateDefinitions',
  ], 'Scenario executor contract');
  const executorContractId = contract.read('executorContractId');
  const executorContractRevision = contract.read('executorContractRevision');
  const implementationClosureDigest = contract.read('implementationClosureDigest');
  const supported = snapshotStringArray(
    contract.read('supportedEvidencePredicateIds'),
    'Supported evidence predicate IDs',
  );
  const definitions = snapshotDenseArray(
    contract.read('evidencePredicateDefinitions'),
    'Evidence predicate definitions',
    (value) => snapshotPredicateDefinition(value),
  );
  const snapshot = {
    executorContractId,
    executorContractRevision,
    implementationClosureDigest,
    supportedEvidencePredicateIds: supported.value,
    evidencePredicateDefinitions: definitions.value,
  };
  const assertUnchanged = (): void => {
    definitions.assertUnchanged();
    supported.assertUnchanged();
    contract.assertUnchanged();
  };
  assertUnchanged();
  return {
    value: validateExecutionContractDefinition(snapshot),
    assertUnchanged,
  };
}

function contractKey(contract: Pick<ExecutionContractDefinition,
  'executorContractId' | 'executorContractRevision' | 'implementationClosureDigest'>): string {
  return canonicalJson({
    executorContractId: contract.executorContractId,
    executorContractRevision: contract.executorContractRevision,
    implementationClosureDigest: contract.implementationClosureDigest,
  });
}

export function createScenarioExecutorRegistry(
  bindingsInput: readonly ScenarioExecutorBinding[],
): ScenarioExecutorRegistry {
  const bindingInputs = snapshotDenseArray(
    bindingsInput,
    'Scenario executor bindings',
    (bindingInput): ValueSnapshot<CapturedInstalledBinding> => {
      const binding = captureStrictObject(bindingInput, [
        'executionContract',
        'executor',
      ], 'Scenario executor binding');
      const executionContract = snapshotExecutionContract(binding.read('executionContract'));
      const executor = binding.read('executor');
      if (executor === null || (typeof executor !== 'object' && typeof executor !== 'function')) {
        throw new Error('Scenario executor binding requires executor');
      }
      const execute = intrinsicGet(executor, 'execute', executor);
      if (typeof execute !== 'function') throw new Error('Scenario executor binding requires execute');
      executionContract.assertUnchanged();
      binding.assertUnchanged();
      assertSecretFreeArtifact(executionContract.value as unknown as JsonValue);
      const installed = intrinsicFreeze({
        executionContract: executionContract.value,
        execute: (request: ScenarioExecutionRequest): Promise<unknown> =>
          intrinsicApply(execute, executor, [request]) as Promise<unknown>,
      });
      const assertUnchanged = (): void => {
        executionContract.assertUnchanged();
        binding.assertUnchanged();
      };
      return {
        value: {
          installed,
          key: contractKey(executionContract.value),
        },
        assertUnchanged,
      };
    },
  );
  if (bindingInputs.value.length === 0) throw new Error('Scenario executor registry requires bindings');
  const bindings: InstalledBinding[] = [];
  const keys: string[] = [];
  for (let index = 0; index < bindingInputs.value.length; index += 1) {
    const captured = bindingInputs.value[index]!;
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
      if (keys[keyIndex] === captured.key) throw new Error('Duplicate scenario executor binding');
    }
    keys[index] = captured.key;
    bindings[index] = captured.installed;
  }
  const registry = intrinsicFreeze({}) as ScenarioExecutorRegistry;
  const byKey = new Map<string, InstalledBinding>();
  for (let index = 0; index < bindings.length; index += 1) {
    intrinsicApply(intrinsicMapSet, byKey, [keys[index]!, bindings[index]!]);
  }
  bindingInputs.assertUnchanged();
  registryStates.set(registry, {
    bindings: intrinsicFreeze(bindings),
    byKey,
  });
  return registry;
}

export function validateConstructedScenarioExecutorRegistry(
  input: unknown,
  requiredContractsInput: readonly ExecutionContractDefinition[],
): ScenarioExecutorRegistry {
  if (input === null || typeof input !== 'object' || !registryStates.has(input)) {
    throw new ControlRejection('executor-registry-required');
  }
  const state = registryStates.get(input)!;
  const requiredInputs = snapshotDenseArray(
    requiredContractsInput,
    'Required scenario executor contracts',
    (value) => snapshotExecutionContract(value),
  );
  requiredInputs.assertUnchanged();
  const installedContracts: ExecutionContractDefinition[] = [];
  for (let index = 0; index < state.bindings.length; index += 1) {
    installedContracts[index] = state.bindings[index]!.executionContract;
  }
  if (
    canonicalJson(installedContracts as unknown as JsonValue) !==
    canonicalJson(requiredInputs.value as unknown as JsonValue)
  ) {
    throw new ControlRejection('executor-contract-mismatch');
  }
  return input as ScenarioExecutorRegistry;
}

export function executeRegisteredScenario(
  registryInput: ScenarioExecutorRegistry,
  authority: ScenarioCaseAuthority,
  request: ScenarioExecutionRequest,
): Promise<unknown> {
  const state = registryStates.get(registryInput);
  if (state === undefined) throw new ControlRejection('executor-registry-required');
  const binding = intrinsicApply(intrinsicMapGet, state.byKey, [contractKey(authority)]) as
    | InstalledBinding
    | undefined;
  if (binding === undefined) throw new ControlRejection('executor-contract-mismatch');
  return intrinsicApply(binding.execute, undefined, [request]) as Promise<unknown>;
}

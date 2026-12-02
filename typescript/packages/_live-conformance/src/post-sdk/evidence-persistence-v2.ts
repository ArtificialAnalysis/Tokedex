import { link, lstat, mkdir, open, realpath, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { isControllerIssuedFinalEvidenceV2, validateFinalEvidenceV2, type FinalEvidenceV2 } from './run-controller-v2.js';
import { validatePostSdkRunBindingV2, type PostSdkRunBindingV2 } from './binding-v2.js';
import type { FinalEvidenceV2Expectation } from './evidence-schema-v2.js';

export interface FinalEvidenceDestinationV2 { readonly evidenceDestinationId: string; }
const destinations = new WeakMap<object, Readonly<{ readonly root: string; readonly device: number; readonly inode: number; readonly expectation: FinalEvidenceV2Expectation }>>();
let stagingSequence = 0;

// This capability defends against accidental replacement and symlink escapes in a trusted local
// directory. A malicious same-user filesystem adversary remains outside this Node-only boundary.
export async function createFinalEvidenceDestinationV2(input: { readonly directory: string; readonly binding: PostSdkRunBindingV2 }): Promise<FinalEvidenceDestinationV2> {
  const binding = validatePostSdkRunBindingV2(input.binding);
  const directory = resolve(input.directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('evidence destination must not be a symlink');
  const destination = Object.freeze({ evidenceDestinationId: binding.authorization.evidenceDestinationId });
  const expectation = Object.freeze({ identity: Object.freeze({ authorizationId: binding.authorization.authorizationId, planDigest: binding.plan.planDigest, manifestDigest: binding.plan.manifestDigest, registryDigest: binding.plan.scenarioContractRegistryDigest, authorizationDigest: binding.authorization.contentDigest, v2AuthorityDigest: binding.v2AuthorizationDigest!, reviewedSourceDigest: binding.plan.source.reviewedSourceDigest, compiledConfigurationRevision: binding.plan.source.compiledConfigurationRevision, compiledConfigurationDigest: binding.plan.source.compiledConfigurationDigest, runId: binding.authorization.runId, evidenceId: binding.authorization.evidenceId, evidenceDestinationId: binding.authorization.evidenceDestinationId, budgetId: binding.budget.identity.budgetId }), sourceRevision: binding.authorization.sourceRevision, globalCallCap: binding.budget.identity.globalCallCap, providerCalls: binding.budget.identity.providerCaps, orderedCases: binding.authorization.orderedCases, caseGroups: binding.cases.map((item) => ({ caseId: item.authority.scenario.caseId, groupId: item.groupId })) });
  const root = await realpath(directory); const identity = await stat(root);
  destinations.set(destination, Object.freeze({ root, device: identity.dev, inode: identity.ino, expectation }));
  return destination;
}

function filename(evidence: FinalEvidenceV2): string {
  return `${createHash('sha256').update(`${evidence.identity.evidenceDestinationId}\0${evidence.identity.evidenceId}`).digest('hex')}.json`;
}

export async function persistFinalEvidenceV2(input: {
  readonly destination: FinalEvidenceDestinationV2;
  readonly evidence: FinalEvidenceV2;
}): Promise<string> {
  const evidenceInput = input.evidence;
  const destinationInput = input.destination;
  if (!isControllerIssuedFinalEvidenceV2(evidenceInput)) throw new Error('controller-issued frozen evidence required');
  const destination = destinations.get(destinationInput);
  if (destination === undefined || destinationInput.evidenceDestinationId !== evidenceInput.identity.evidenceDestinationId) throw new Error('authorized evidence destination capability required');
  const evidence = validateFinalEvidenceV2(evidenceInput, destination.expectation);
  const root = destination.root;
  const rootIdentity = await lstat(root);
  if (rootIdentity.isSymbolicLink() || rootIdentity.dev !== destination.device || rootIdentity.ino !== destination.inode) throw new Error('evidence destination identity changed');
  const path = join(root, filename(evidence));
  if (!path.startsWith(`${root}/`)) throw new Error('evidence path escapes destination');
  const payload = `${JSON.stringify(evidence)}\n`;
  const stagingPath = `${path}.${Date.now().toString(36)}-${(stagingSequence++).toString(36)}.staging`;
  const handle = await open(stagingPath, 'wx', 0o600);
  try {
    await handle.writeFile(payload, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    const publishedRoot = await lstat(root);
    if (publishedRoot.isSymbolicLink() || publishedRoot.dev !== destination.device || publishedRoot.ino !== destination.inode) throw new Error('evidence destination identity changed');
    await link(stagingPath, path);
  } catch (error) {
    await handle.close();
    await unlink(stagingPath).catch(() => undefined);
    throw error;
  }
  await unlink(stagingPath);
  return path;
}

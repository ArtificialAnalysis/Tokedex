import { readCatalogue } from "../config/catalogue.ts";
import { fixtureDiagnostics, inspectFixtures } from "./fixture-authority.ts";
import { loadRecordingCover } from "./propose-recording-cover.ts";
import { COMPILED_NATIVE_WIRES } from "./providers.ts";

export interface DeploymentRecordings {
  /** Every recording the cover requires of the deployment. */
  readonly required: readonly string[];
  /** The fixture check's diagnostics for those recordings. */
  readonly missing: readonly string[];
  /** Missing recordings the reviewed debt lists already carry. */
  readonly known: readonly string[];
  /** Dialects with no recording double, so nothing is required on them. */
  readonly unmappedDialects: readonly string[];
}

export interface RecordingEvidence {
  readonly deployments: ReadonlyMap<string, DeploymentRecordings>;
  /** Fixture-check diagnostics that name none of the deployments' recordings; the check fails on these too. */
  readonly other: readonly string[];
}

interface EvidenceDeployment {
  readonly deploymentId: string;
  readonly providerId: string;
  readonly upstreamModelId: string;
  readonly operations: readonly { readonly providerDialectId: string }[];
}

/**
 * Attributes the fixture check's diagnostics to deployments. A recording
 * belongs to a deployment when it names the deployment's provider, upstream
 * model and one of its native wires.
 */
export function attributeRecordingEvidence(
  deployments: readonly EvidenceDeployment[],
  required: readonly string[],
  checked: {
    readonly diagnostics: readonly string[];
    readonly known: readonly string[];
  },
): RecordingEvidence {
  const attributed = new Set<string>();
  const entries = deployments.map((deployment) => {
    const dialects = [
      ...new Set(deployment.operations.map((entry) => entry.providerDialectId)),
    ];
    const wires = new Set(
      dialects.flatMap((dialect) => COMPILED_NATIVE_WIRES[dialect] ?? []),
    );
    const own = required.filter((id) => {
      const [provider, wire, , model] = JSON.parse(id) as string[];
      return (
        provider === deployment.providerId &&
        model === deployment.upstreamModelId &&
        wires.has(wire!)
      );
    });
    const mentions = (entry: string) =>
      own.some((id) => entry.includes(` ${id}`));
    const missing = checked.diagnostics.filter(mentions);
    for (const entry of missing) attributed.add(entry);
    return [
      deployment.deploymentId,
      {
        required: own,
        missing,
        known: checked.known.filter(mentions),
        unmappedDialects: dialects
          .filter((dialect) => COMPILED_NATIVE_WIRES[dialect] === undefined)
          .sort(),
      },
    ] as const;
  });
  return {
    deployments: new Map(entries),
    other: checked.diagnostics.filter((entry) => !attributed.has(entry)),
  };
}

/** The fixture check's evidence for these deployments, from the catalogue and fixtures on disk. */
export async function recordingEvidence(
  deploymentIds: readonly string[],
): Promise<RecordingEvidence> {
  const { compiled } = readCatalogue();
  const cover = await loadRecordingCover();
  const authority = { ...compiled, recordingCover: cover };
  // Known debt comes back in `known`; its per-gap warnings would only repeat it.
  const checked = fixtureDiagnostics(
    authority,
    await inspectFixtures(authority),
    () => undefined,
  );
  const deployments = deploymentIds.map((deploymentId) => {
    const deployment = compiled.deployments.find(
      (entry) => entry.deploymentId === deploymentId,
    );
    if (deployment === undefined)
      throw new Error(`unknown deployment ${deploymentId}`);
    return deployment;
  });
  return attributeRecordingEvidence(deployments, cover.required, checked);
}

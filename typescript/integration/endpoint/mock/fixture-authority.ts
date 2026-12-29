import { readdir, readFile, stat, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { format } from "prettier";
import { thinkingVariantKey, type Fixture } from "@tokedex/llm-replay";
import { COMPILED_NATIVE_WIRES, PROVIDER_WIRES } from "./providers.ts";
import {
  coordinateId,
  type RecordingCoverPolicy,
} from "./recording-cover-policy.ts";
import {
  checkRecordingEvidence,
  hasRecordedReasoning,
} from "./recording-known-gaps.ts";
import {
  canonicalStringify,
  FIXTURES_ROOT,
  FIXTURE_SCHEMA,
  fixturePath,
} from "./fixtures.ts";

export interface FixtureAuthority {
  recordingCover?: RecordingCoverPolicy;
  deployments: readonly {
    providerId: string;
    upstreamModelId: string;
    operations: readonly { providerDialectId: string }[];
  }[];
}

export function allowedFixtureResponses(authority: FixtureAuthority) {
  const allowed = new Set<string>();
  for (const deployment of authority.deployments) {
    for (const operation of deployment.operations) {
      const provider = deployment.providerId;
      const wire = COMPILED_NATIVE_WIRES[operation.providerDialectId];
      if (
        !PROVIDER_WIRES.some(
          (entry) => entry.provider === provider && entry.wire === wire,
        )
      )
        continue;
      for (const key of [
        deployment.upstreamModelId,
        ...(wire === "messages"
          ? [thinkingVariantKey(deployment.upstreamModelId)]
          : []),
      ]) {
        allowed.add(`${provider}/${wire}/${key}`);
      }
    }
  }
  return (provider: string, wire: string, key: string, scenario?: string) =>
    allowed.has(`${provider}/${wire}/${key}`) &&
    (!authority.recordingCover ||
      (scenario !== undefined &&
        authority.recordingCover.allows({
          provider,
          wire,
          model: key,
          key: scenario,
        })));
}

/** Read every tuple, not just those touched by a scoped recording. */
export async function inspectFixtures(
  authority: FixtureAuthority,
  root = FIXTURES_ROOT,
) {
  const allows = allowedFixtureResponses({
    deployments: authority.deployments,
  });
  const files: { path: string; fixture: Fixture; orphans: string[] }[] = [];
  async function walk(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      let fixture: Fixture;
      try {
        fixture = JSON.parse(await readFile(path, "utf8")) as Fixture;
      } catch (error) {
        throw new Error(`${path}: ${(error as Error).message}`);
      }
      if (
        fixture?.schema !== FIXTURE_SCHEMA ||
        !fixture.responses ||
        typeof fixture.responses !== "object" ||
        Array.isArray(fixture.responses)
      ) {
        throw new Error(
          `${path}: expected ${FIXTURE_SCHEMA} fixture with responses map`,
        );
      }
      if (fixturePath(fixture, root) !== path)
        throw new Error(`${path}: fixture tuple does not match its path`);
      const orphans = Object.keys(fixture.responses)
        .filter(
          (key) => !allows(fixture.provider, fixture.wire, key, fixture.key),
        )
        .sort();
      for (const key of orphans) delete fixture.responses[key];
      files.push({ path, fixture, orphans });
    }
  }
  await walk(root);
  return files;
}

function fixtureCoordinates(files: readonly { fixture: Fixture }[]) {
  return new Set(
    files.flatMap(({ fixture }) =>
      Object.keys(fixture.responses).map((model) =>
        coordinateId({ ...fixture, model }),
      ),
    ),
  );
}

export function fixtureReasoningCoordinates(
  files: readonly { fixture: Fixture }[],
) {
  return new Set(
    files.flatMap(({ fixture }) =>
      Object.entries(fixture.responses)
        .filter(([, response]) =>
          hasRecordedReasoning(fixture.provider, fixture.wire, response.body),
        )
        .map(([model]) => coordinateId({ ...fixture, model })),
    ),
  );
}

function repairDiagnostic(diagnostic: string, root: string) {
  const hint = diagnostic.startsWith("resolved known recording gap")
    ? "Remove the resolved coordinate from mock/recording-known-gaps.json; the list may only shrink"
    : diagnostic.startsWith("missing recording scenario")
      ? "add scenario keys for this capability to scenarioKeys in mock/recording-cover-policy.ts"
      : diagnostic.startsWith("stale assignment") ||
          diagnostic.startsWith("missing assigned witness")
        ? "Run node --import tsx mock/propose-recording-cover.ts --write and review the baseline diff"
        : diagnostic.startsWith("missing ")
          ? "Record the missing scenario keys shown above with node --import tsx mock/run-mockgen.ts --scope <scope containing those scenario keys>, then generate fixtures"
          : `Run node --import tsx mock/generate-fixtures.ts --prune${root === FIXTURES_ROOT ? "" : ` --fixtures ${JSON.stringify(root)}`}`;
  return `${diagnostic}\n${hint}`;
}

/**
 * Every diagnostic the fixture check fails on, and apart from them the
 * missing recordings the reviewed debt lists carry.
 */
export function fixtureDiagnostics(
  authority: FixtureAuthority,
  files: readonly { path: string; fixture: Fixture; orphans: string[] }[],
  warn?: (message: string) => void,
) {
  const cover = authority.recordingCover
    ? checkRecordingEvidence(
        authority.recordingCover,
        fixtureCoordinates(files),
        undefined,
        fixtureReasoningCoordinates(files),
        warn,
      )
    : undefined;
  const diagnostics = files.flatMap(({ path, fixture, orphans }) => [
    ...orphans.map(
      (key) => `${path}: orphan response key ${JSON.stringify(key)}`,
    ),
    ...(Object.keys(fixture.responses).length === 0
      ? [`${path}: empty responses map`]
      : []),
  ]);
  if (cover) diagnostics.push(...cover.extras, ...cover.missing);
  return { diagnostics, known: cover?.known ?? [] };
}

export async function checkFixtures(
  authority: FixtureAuthority,
  root = FIXTURES_ROOT,
) {
  if (!(await stat(root)).isDirectory())
    throw new Error(`${root}: expected fixture directory`);
  const files = await inspectFixtures(authority, root);
  const { diagnostics } = fixtureDiagnostics(authority, files);
  if (diagnostics.length)
    throw new Error(
      diagnostics.map((entry) => repairDiagnostic(entry, root)).join("\n"),
    );
  return files.length;
}

export async function pruneFixtures(
  authority: FixtureAuthority,
  root = FIXTURES_ROOT,
) {
  const files = await inspectFixtures(authority, root);
  const allows = allowedFixtureResponses(authority);
  for (const file of files) {
    for (const model of Object.keys(file.fixture.responses)) {
      if (
        allows(
          file.fixture.provider,
          file.fixture.wire,
          model,
          file.fixture.key,
        )
      )
        continue;
      delete file.fixture.responses[model];
      file.orphans.push(model);
    }
  }
  const cover = authority.recordingCover
    ? checkRecordingEvidence(
        authority.recordingCover,
        fixtureCoordinates(files),
        undefined,
        fixtureReasoningCoordinates(files),
      )
    : undefined;
  if (
    cover?.missing.length ||
    cover?.extras.some((entry) => entry.startsWith("stale assignment"))
  )
    throw new Error(
      [...cover.extras, ...cover.missing]
        .map((entry) => repairDiagnostic(entry, root))
        .join("\n"),
    );
  const changed = files.filter(
    (file) =>
      file.orphans.length > 0 ||
      Object.keys(file.fixture.responses).length === 0,
  );
  for (const { path, fixture } of changed) {
    if (Object.keys(fixture.responses).length === 0) {
      await unlink(path);
      continue;
    }
    await writeFile(
      path,
      await format(canonicalStringify(fixture), { filepath: path }),
      "utf8",
    );
  }
  return changed.map((file) => file.path);
}

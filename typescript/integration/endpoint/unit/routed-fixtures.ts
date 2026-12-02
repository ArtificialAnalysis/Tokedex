import { fixtureId } from "../mock/fixtures.ts";
import { PROVIDER_WIRES, compiledWire } from "../mock/providers.ts";
import { cellFixtureKeys, cellRoute } from "../mock/scope.ts";
import { replayUnready } from "../targets/compiled-route.ts";
import type { resolveScope } from "../mock/scope.ts";

type Scope = Awaited<ReturnType<typeof resolveScope>>;

/**
 * Each fixture a scope's cells can reach, read from the compiled routes of
 * the catalogue the scope resolved: every key of a cell on every member of
 * its Group, on the wire that member's provider speaks. Only a member a
 * replay session leaves unready (replayUnready) is left out; a
 * new host in the catalogue changes this and no test list.
 */
function routedFixtures(scope: Scope) {
  return scope.cells.flatMap((cell) =>
    // A replay session leaves a replay-unready member unready, so it needs none.
    (cellRoute(scope, cell)?.deployments ?? [])
      .filter((deployment) => !replayUnready(deployment))
      .flatMap((deployment) => {
        const { provider, wire } = compiledWire(deployment);
        return cellFixtureKeys(cell).map((key) => ({
          cell,
          strategy: cellRoute(scope, cell)!.strategy,
          deploymentId: deployment.deploymentId,
          id: fixtureId({ key, provider, wire }),
          key,
          provider,
          wire,
        }));
      }),
  );
}

const ids = (fixtures: readonly { id: string }[]) =>
  [...new Set(fixtures.map(({ id }) => id))].sort();

/** The key the recorder loads to reach one provider wire. */
function recorderCredential(id: string) {
  const [provider, wire] = id.split("/");
  const entry = PROVIDER_WIRES.find(
    (candidate) => candidate.provider === provider && candidate.wire === wire,
  );
  if (entry === undefined) throw new Error(`no recorder wire for ${id}`);
  return entry.credential;
}

const credentialsFor = (fixtureIds: readonly string[]) =>
  [...new Set(fixtureIds.map(recorderCredential))].sort();

export { credentialsFor, ids, routedFixtures };

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  buildDirectGroupCells,
  DIRECT_GROUP_DELAY_SCENARIO,
  DIRECT_GROUP_RETENTION_MS,
} from "../matrix/direct-group-cells.ts";
import type { ContinuationLookupObservation } from "./continuation-loss-control.ts";
import { closeServer, listenLoopback, readJsonBody } from "./http.ts";

export const DIRECT_GROUP_PHASES = Object.freeze([
  "prepare",
  "advance-six-minutes",
  "inspect-six-minutes",
  "prepare-expiry",
  "advance-expiry",
  "inspect-expiry",
] as const);

export async function startDirectGroupControl(control: {
  reset(): Promise<void>;
  advance(milliseconds: number): Promise<void>;
  inspect(): Promise<ContinuationLookupObservation>;
}) {
  const capability = randomBytes(32).toString("hex");
  const cells = new Set(
    buildDirectGroupCells()
      .filter((cell) => cell.scenario === DIRECT_GROUP_DELAY_SCENARIO)
      .map((cell) => cell.id),
  );
  let active: string | undefined;
  let index = 0;
  let busy = false;
  const server = createServer(
    (request, response) =>
      void (async () => {
        let acquired = false;
        try {
          if (request.method !== "POST" || request.url !== `/${capability}`)
            throw new Error("invalid direct Group clock capability");
          const body = (await readJsonBody(request, 4096)) as {
            cellId?: string;
            phase?: string;
          };
          if (
            !cells.has(body.cellId ?? "") ||
            busy ||
            (active !== undefined && active !== body.cellId)
          )
            throw new Error("unknown or concurrent direct Group clock cell");
          if (body.phase === "cancel") {
            active = undefined;
            index = 0;
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ cancelled: true }));
            return;
          }
          if (
            typeof body.phase !== "string" ||
            body.phase !== DIRECT_GROUP_PHASES[index]
          )
            throw new Error("direct Group clock phase is out of order");
          busy = acquired = true;
          active = body.cellId;
          let result: unknown = {};
          if (body.phase.startsWith("prepare")) await control.reset();
          else if (body.phase.startsWith("advance")) {
            const elapsedMs =
              body.phase === "advance-six-minutes"
                ? 6 * 60 * 1000
                : DIRECT_GROUP_RETENTION_MS + 1;
            await control.advance(elapsedMs);
            result = { elapsedMs };
          } else result = await control.inspect();
          index += 1;
          if (index === DIRECT_GROUP_PHASES.length) {
            index = 0;
            active = undefined;
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(result));
        } catch (error) {
          response.writeHead(500, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              error:
                error instanceof Error
                  ? error.message
                  : "direct Group clock failed",
            }),
          );
        } finally {
          if (acquired) busy = false;
        }
      })(),
  );
  const origin = await listenLoopback(server);
  return { url: `${origin}/${capability}`, stop: () => closeServer(server) };
}

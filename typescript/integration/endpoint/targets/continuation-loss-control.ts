import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

import {
  buildContinuationLossCells,
  type ContinuationLossCell,
} from "../matrix/continuation-loss-cells.ts";
import { closeServer, listenLoopback, readJsonBody } from "./http.ts";

export const CONTINUATION_CONTROL_ENV =
  "AA_ROUTER_INTEGRATION_CONTINUATION_CONTROL";
export type ContinuationPhase = Readonly<{
  callId: string;
  seedCalls: number;
  seedModel: string;
  seedDeployment: string;
  seedOwnerKey: string;
  seedPublicModelGroup: string;
  priorRevision: string;
  currentRevision: string;
  instanceBefore: number;
  instanceAfter: number;
  mechanism:
    | "seed"
    | "expired"
    | "embedded-restarted"
    | "durable-retained"
    | "revision-replaced"
    | "model-namespace-changed";
  originalLeaseHits: number;
}>;
export function continuationPhase(
  seed: {
    callId: string;
    seedCalls: number;
    seedDeployment: string;
    revision: string;
    ownerKey: string;
    publicModelGroup: string;
  },
  options: Omit<
    ContinuationPhase,
    | "callId"
    | "seedCalls"
    | "seedDeployment"
    | "seedOwnerKey"
    | "seedPublicModelGroup"
    | "priorRevision"
  >,
): ContinuationPhase {
  return Object.freeze({
    ...options,
    callId: seed.callId,
    seedCalls: seed.seedCalls,
    seedDeployment: seed.seedDeployment,
    priorRevision: seed.revision,
    seedOwnerKey: seed.ownerKey,
    seedPublicModelGroup: seed.publicModelGroup,
  });
}

export type ContinuationLookupObservation = Readonly<{
  ownerKey: string;
  publicModelGroup: string;
  hits: number;
}>;
export type ContinuationLossControl = {
  prepare(cell: ContinuationLossCell): Promise<ContinuationPhase>;
  transition(cell: ContinuationLossCell): Promise<ContinuationPhase>;
  inspect(cell: ContinuationLossCell): Promise<ContinuationLookupObservation>;
};

export async function startContinuationLossControl(
  control: ContinuationLossControl,
) {
  const capability = randomBytes(32).toString("hex");
  const cells = new Map(
    buildContinuationLossCells().map((cell) => [cell.id, cell]),
  );
  let active: string | undefined;
  let transitioning = false;
  let nextPhase: "prepare" | "inspect-present" | "transition" | "inspect" =
    "prepare";
  const server = createServer(
    (request, response) =>
      void (async () => {
        try {
          if (request.method !== "POST" || request.url !== `/${capability}`)
            throw new Error("invalid continuation fixture capability");
          const body = (await readJsonBody(request, 4096)) as {
            cellId?: string;
            phase?: string;
          };
          const cell = cells.get(body.cellId ?? "");
          if (cell === undefined || transitioning)
            throw new Error("unknown or concurrent continuation fixture cell");
          if (body.phase === "cancel") {
            if (active !== undefined && active !== cell.id)
              throw new Error(
                "continuation fixture cancellation has no matching cell",
              );
            active = undefined;
            nextPhase = "prepare";
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ cancelled: true }));
            return;
          }
          if (
            body.phase !== "prepare" &&
            body.phase !== "inspect-present" &&
            body.phase !== "transition" &&
            body.phase !== "inspect"
          )
            throw new Error("unknown continuation fixture phase");
          if (body.phase !== "prepare" && active !== cell.id)
            throw new Error(
              "continuation fixture transition has no matching seed",
            );
          if (body.phase === "prepare" && active !== undefined)
            throw new Error(
              "continuation fixture previous cell was not inspected",
            );
          if (body.phase !== nextPhase)
            throw new Error("continuation fixture phase is out of order");
          transitioning = true;
          const phase =
            await control[
              body.phase === "inspect-present" ? "inspect" : body.phase
            ](cell);
          active = body.phase === "inspect" ? undefined : cell.id;
          nextPhase =
            body.phase === "prepare"
              ? "inspect-present"
              : body.phase === "inspect-present"
                ? "transition"
                : body.phase === "transition"
                  ? "inspect"
                  : "prepare";
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(phase));
        } catch (error) {
          response.writeHead(500, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              error:
                error instanceof Error
                  ? error.message
                  : "continuation fixture failed",
            }),
          );
        } finally {
          transitioning = false;
        }
      })(),
  );
  const origin = await listenLoopback(server);
  return { url: `${origin}/${capability}`, stop: () => closeServer(server) };
}

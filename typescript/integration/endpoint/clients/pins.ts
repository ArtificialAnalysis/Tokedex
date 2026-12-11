import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EndpointIntegrationError } from "../errors.ts";
import { headlessAgentBins } from "./headless-agent-bins.ts";
import { clientVersions } from "./versions.ts";
import type { ClientPin, ClientPins } from "./types.ts";

const PINS_PATH = join(dirname(fileURLToPath(import.meta.url)), "pins.json");
const ENFORCE_VARIABLE = "AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS";

/**
 * The agent CLI versions used to verify the committed provider fixtures. CI
 * installs exactly these from npm and enforces them. Mocked replay enforces
 * pins when the flag is set; record runs and direct live runs always enforce.
 */
async function readClientPins(path = PINS_PATH): Promise<ClientPins> {
  return JSON.parse(await readFile(path, "utf8")).clients;
}

function pinsEnforced(environment = process.env) {
  return environment[ENFORCE_VARIABLE]?.trim() === "1";
}

function clientBinaries(environment = process.env) {
  return {
    codexBin: environment.AA_ROUTER_CODEX_BIN ?? "codex",
    claudeBin: environment.AA_ROUTER_CLAUDE_BIN ?? "claude",
    copilotBin: environment.AA_ROUTER_COPILOT_BIN ?? "copilot",
    headlessAgentBins: headlessAgentBins(environment),
  };
}

/**
 * Assert every reported client version equals its pinned version.
 * `versions` is the clientVersions() shape: { codex, claude, copilot, ... }
 * holding the first line of `--version` output that carries a number.
 */
function assertClientPins(
  versions: Record<string, unknown>,
  pins: Readonly<Record<string, Pick<ClientPin, "package" | "version">>>,
) {
  const drift = [];
  for (const [client, reported] of Object.entries(versions)) {
    const pin = pins[client];
    if (pin === undefined) continue;
    const version =
      typeof reported === "string"
        ? reported.match(
            /(?<![\d.])\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?\b(?!\.?\d)/u,
          )?.[0]
        : undefined;
    if (version !== pin.version) {
      drift.push(
        `${client}: found ${JSON.stringify(reported ?? null)}, pinned ${pin.package}@${pin.version}`,
      );
    }
  }
  if (drift.length > 0) {
    throw new EndpointIntegrationError(
      `agent client versions differ from clients/pins.json:\n  ${drift.join("\n  ")}`,
    );
  }
}

/** Live clients always use the pins; mocked replay may opt in. */
async function enforceClientPins(
  versions: Record<string, unknown>,
  environment = process.env,
) {
  const replay =
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY ===
    "mocked-replay-v1";
  if (replay && !pinsEnforced(environment)) return;
  assertClientPins(versions, await readClientPins());
}

async function enforceClientPinsForRun(
  clients: readonly string[],
  {
    environment = process.env,
    record = false,
  }: {
    environment?: NodeJS.ProcessEnv;
    record?: boolean;
  } = {},
) {
  if (!record && !pinsEnforced(environment)) return;
  const pins = await readClientPins();
  const requested = [...new Set(clients)].filter(
    (client) => pins[client.replace(/-cli$/u, "")] !== undefined,
  );
  if (requested.length === 0) return;
  const temporaryRoot = await mkdtemp(join(tmpdir(), "aa-router-client-pins-"));
  try {
    const versions = await clientVersions(
      {
        ...clientBinaries(environment),
        stirrupPython: "",
        temporaryRoot,
      },
      requested,
    );
    assertClientPins(versions, pins);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

export {
  ENFORCE_VARIABLE,
  assertClientPins,
  clientBinaries,
  enforceClientPins,
  enforceClientPinsForRun,
  pinsEnforced,
  readClientPins,
};

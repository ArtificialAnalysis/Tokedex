import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  EPHEMERAL_REMOVE_OPTIONS,
  STIRRUP_DRIVER,
  INTEGRATION_ROOT,
} from "../config/paths.ts";
import { HEADLESS_AGENT_CLIENTS } from "../matrix/dimensions.ts";
import { headlessAgentBin } from "./headless-agent-bins.ts";
import { runProcess, smokeEnvironment } from "./process.ts";
import type { ClientTools } from "./types.ts";
async function commandVersion(
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv | undefined = undefined,
) {
  const result = await runProcess(command, args, {
    cwd: INTEGRATION_ROOT,
    env: environment ?? smokeEnvironment(),
    processTimeoutMs: 30_000,
  });
  return (
    result.output
      .trim()
      .split(/\r?\n/u)
      .find((line) => /\d+\.\d+/u.test(line)) ?? result.output.trim()
  );
}

async function clientVersions(
  context: ClientTools,
  requestedClients: string[] | undefined = undefined,
) {
  const versionHome = await mkdtemp(join(context.temporaryRoot, "versions-"));
  const requested =
    requestedClients === undefined ? undefined : new Set(requestedClients);
  const includes = (...clients: string[]) =>
    requested === undefined || clients.some((client) => requested.has(client));
  try {
    const versions: Record<string, string> = {};
    if (includes("codex-cli"))
      versions.codex = await commandVersion(context.codexBin, ["--version"], {
        ...smokeEnvironment(),
        CODEX_HOME: join(versionHome, "codex"),
      });
    if (includes("claude-cli"))
      versions.claude = await commandVersion(context.claudeBin, ["--version"], {
        ...smokeEnvironment(),
        CLAUDE_CONFIG_DIR: join(versionHome, "claude"),
      });
    if (includes("copilot-cli"))
      versions.copilot = await commandVersion(
        context.copilotBin,
        ["--version"],
        {
          ...smokeEnvironment(),
          COPILOT_HOME: join(versionHome, "copilot"),
          COPILOT_AUTO_UPDATE: "false",
          COPILOT_OFFLINE: "true",
        },
      );
    if (includes("stirrup", "stirrup-agent"))
      versions.stirrup = await commandVersion(context.stirrupPython, [
        STIRRUP_DRIVER,
        "--version",
      ]);
    for (const client of HEADLESS_AGENT_CLIENTS) {
      if (!includes(client)) continue;
      const home = join(versionHome, client);
      await mkdir(home, { recursive: true });
      versions[client] = await commandVersion(
        headlessAgentBin(client, context),
        ["--version"],
        { ...smokeEnvironment(), HOME: home },
      );
    }
    if (includes("curl"))
      versions.curl = await commandVersion("curl", ["--version"]);
    return versions;
  } finally {
    await rm(versionHome, EPHEMERAL_REMOVE_OPTIONS);
  }
}

async function gitSha() {
  return (
    await runProcess("git", ["rev-parse", "HEAD"], { cwd: INTEGRATION_ROOT })
  ).output.trim();
}

export { clientVersions, gitSha };

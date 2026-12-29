import { STIRRUP_DRIVER, INTEGRATION_ROOT } from "../config/paths.ts";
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
  const requested =
    requestedClients === undefined ? undefined : new Set(requestedClients);
  const includes = (...clients: string[]) =>
    requested === undefined || clients.some((client) => requested.has(client));
  const versions: Record<string, string> = {};
  if (includes("stirrup", "stirrup-agent"))
    versions.stirrup = await commandVersion(context.stirrupPython, [
      STIRRUP_DRIVER,
      "--version",
    ]);
  if (includes("curl"))
    versions.curl = await commandVersion("curl", ["--version"]);
  return versions;
}

async function gitSha() {
  return (
    await runProcess("git", ["rev-parse", "HEAD"], { cwd: INTEGRATION_ROOT })
  ).output.trim();
}

export { clientVersions, gitSha };

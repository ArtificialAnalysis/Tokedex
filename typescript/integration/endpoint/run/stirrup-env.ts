import { spawn } from "node:child_process";
import { join } from "node:path";

import {
  MANAGED_PYTHON_ROOT,
  PYTHON_PROJECT,
  INTEGRATION_ROOT,
} from "../config/paths.ts";
import { EndpointIntegrationError } from "../errors.ts";
import {
  ENVIRONMENT_VARIABLE,
  KNOWN_CREDENTIAL_VARIABLES,
} from "./credentials.ts";
function runCommand(
  command: string,
  args: string[],
  { cwd = INTEGRATION_ROOT, env = process.env } = {},
): Promise<{ output: string }> {
  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.once("error", (error) => {
      rejectCommand(
        new EndpointIntegrationError(
          `${command} could not be started: ${error.message}`,
        ),
      );
    });
    child.once("close", (code, signal) => {
      const text = Buffer.concat(output).toString("utf8");
      if (code === 0) {
        resolveCommand({ output: text });
        return;
      }
      rejectCommand(
        new EndpointIntegrationError(
          `${command} failed (${signal ?? `exit ${String(code)}`}): ${text.trim().slice(-2_000)}`,
        ),
      );
    });
  });
}

function managedStirrupPlan(
  environment: NodeJS.ProcessEnv = process.env,
  secretEnvNames: string[] = [],
): {
  args: string[];
  command: string;
  environment: NodeJS.ProcessEnv;
  python: string;
} {
  const uvEnvironment = { ...environment };
  const configuredCredential =
    environment.AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR?.trim();
  for (const variable of new Set([
    ...(configuredCredential !== undefined &&
    ENVIRONMENT_VARIABLE.test(configuredCredential)
      ? [configuredCredential]
      : []),
    ...KNOWN_CREDENTIAL_VARIABLES,
    ...Object.keys(environment).filter((variable) =>
      variable.endsWith("_API_KEY"),
    ),
    "AA_ROUTER_INTEGRATION_API_KEY",
    "AA_ROUTER_INTEGRATION_API_KEY_FILE",
    "AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR",
    "AA_ROUTER_API_KEY_FILE",
    ...secretEnvNames,
  ])) {
    delete uvEnvironment[variable];
  }
  const python =
    process.platform === "win32"
      ? join(MANAGED_PYTHON_ROOT, "Scripts", "python.exe")
      : join(MANAGED_PYTHON_ROOT, "bin", "python");
  return {
    args: ["sync", "--locked", "--project", PYTHON_PROJECT],
    command: environment.UV_BIN?.trim() || "uv",
    environment: {
      ...uvEnvironment,
      UV_NO_PROGRESS: "1",
      UV_PROJECT_ENVIRONMENT: MANAGED_PYTHON_ROOT,
    },
    python,
  };
}

async function syncManagedStirrup({
  environment = process.env,
  runner = runCommand,
  secretEnvNames = [],
}: {
  environment?: NodeJS.ProcessEnv;
  runner?: typeof runCommand;
  secretEnvNames?: string[];
} = {}) {
  const plan = managedStirrupPlan(environment, secretEnvNames);
  await runner(plan.command, plan.args, {
    cwd: INTEGRATION_ROOT,
    env: plan.environment,
  });
  return plan.python;
}

export { managedStirrupPlan, syncManagedStirrup };

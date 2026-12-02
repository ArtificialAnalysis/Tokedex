import { EndpointIntegrationError } from "../errors.ts";
import { ROUTER_BEARERS } from "../targets/bearer.ts";
import { REVIEWED_NONPROD_SOURCE } from "./target.ts";

const PROVIDER_API_KEY = /^[^\x00-\x20\x7f"\\]{16,4096}$/u;

const ENVIRONMENT_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const HOST_CREDENTIAL_VARIABLES = Object.freeze({
  "api.anthropic.com": "ANTHROPIC_API_KEY",
  "api.openai.com": "OPENAI_API_KEY",
});

const KNOWN_CREDENTIAL_VARIABLES = Object.freeze([
  "AA_ROUTER_API_KEY_PREVIEW",
  ...Object.values(HOST_CREDENTIAL_VARIABLES),
]);

export type CredentialTarget = {
  baseUrl?: string;
  kind?: string;
  label?: string;
  protocol?: string;
  source?: string;
};

function validatedApiKey(
  value: string | undefined,
  variable: string,
  target: CredentialTarget | undefined,
) {
  const apiKey = value?.trim();
  if (!apiKey) return undefined;
  const patterns =
    target?.protocol === "router" ? ROUTER_BEARERS : [PROVIDER_API_KEY];
  if (!patterns.some((pattern) => pattern.test(apiKey))) {
    throw new EndpointIntegrationError(`${variable} is not a valid API key`);
  }
  return apiKey;
}

function defaultCredentialVariable(target: CredentialTarget | undefined) {
  if (target?.kind === "router" && target.source === REVIEWED_NONPROD_SOURCE) {
    return "AA_ROUTER_API_KEY_PREVIEW";
  }
  if (typeof target?.baseUrl !== "string") return undefined;
  let hostname;
  try {
    hostname = new URL(target?.baseUrl).hostname;
  } catch {
    return undefined;
  }
  return (HOST_CREDENTIAL_VARIABLES as Record<string, string>)[hostname];
}

function credentialVariable(
  environment: NodeJS.ProcessEnv = process.env,
  target?: CredentialTarget | undefined,
) {
  const configured = environment.AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR;
  if (configured !== undefined) {
    const variable = configured.trim();
    if (!ENVIRONMENT_VARIABLE.test(variable)) {
      throw new EndpointIntegrationError(
        "AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR must name one environment variable",
      );
    }
    return variable;
  }
  return defaultCredentialVariable(target);
}

async function resolveApiKey(
  environment: NodeJS.ProcessEnv = process.env,
  target?: CredentialTarget | undefined,
) {
  const variable = credentialVariable(environment, target);
  if (!variable) {
    throw new EndpointIntegrationError(
      "set AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR to the name of the environment variable containing the target API key",
    );
  }
  const apiKey = validatedApiKey(environment[variable], variable, target);
  if (apiKey) return apiKey;
  throw new EndpointIntegrationError(
    `${variable} is not set; export the credential or select another variable with AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR`,
  );
}

export {
  ENVIRONMENT_VARIABLE,
  KNOWN_CREDENTIAL_VARIABLES,
  credentialVariable,
  defaultCredentialVariable,
  resolveApiKey,
};

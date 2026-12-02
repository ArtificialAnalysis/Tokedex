import { randomUUID } from "node:crypto";

/** Every generated run directory name starts with this prefix. */
export const RUN_ID_PREFIX = "endpoint-";

export function integrationRunId(environment = process.env) {
  const supplied = environment.AA_ROUTER_INTEGRATION_RUN_ID?.trim();
  if (supplied) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(supplied)) {
      throw new Error("internal integration run id contains unsafe characters");
    }
    return supplied;
  }
  return `${RUN_ID_PREFIX}${new Date().toISOString().replaceAll(/[:.]/gu, "-")}-${randomUUID().slice(0, 8)}`;
}

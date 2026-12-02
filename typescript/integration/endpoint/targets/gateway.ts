import { startCompiledGatewayTarget } from "./gateway-compiled.ts";
import type { TargetOptions } from "./types.ts";

/** The public gateway target runs the installed compiled Node artifact. */
async function startGatewayTarget(options: TargetOptions) {
  const target = await startCompiledGatewayTarget(options);
  return Object.freeze({ ...target, kind: "gateway" });
}

export { startGatewayTarget };

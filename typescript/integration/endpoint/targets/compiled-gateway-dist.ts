import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { TYPESCRIPT_ROOT } from "../config/paths.ts";
import type * as compiledFromStore from "../../../packages/gateway/dist/compiled/from-store.js";
import type * as installedAuthority from "../../../packages/gateway/dist/compiled/installed-authority.js";
import type * as compiledApp from "../../../packages/gateway/dist/compiled/app.js";

// The gateway's public entry points do not export its store composition or
// installed authority, so the compiled targets load them from the built
// package, exactly as the gateway composes them.
const GATEWAY_DIST = join(TYPESCRIPT_ROOT, "packages", "gateway", "dist");
const { createCompiledGatewayDepsFromStore } = (await import(
  pathToFileURL(join(GATEWAY_DIST, "compiled", "from-store.js")).href
)) as typeof compiledFromStore;
const { createInstalledCompiledGatewayAuthority } = (await import(
  pathToFileURL(join(GATEWAY_DIST, "compiled", "installed-authority.js")).href
)) as typeof installedAuthority;
const { createCompiledGatewayApp } = (await import(
  pathToFileURL(join(GATEWAY_DIST, "compiled", "app.js")).href
)) as typeof compiledApp;

export {
  createCompiledGatewayApp,
  createCompiledGatewayDepsFromStore,
  createInstalledCompiledGatewayAuthority,
};

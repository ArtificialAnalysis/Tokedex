// The gateway's public entry points do not export its store composition or installed authority, so this loads its source.
export { createCompiledGatewayApp } from "../../../packages/gateway/src/compiled/app.ts";
export { createCompiledGatewayDepsFromStore } from "../../../packages/gateway/src/compiled/from-store.ts";
export { createInstalledCompiledGatewayAuthority } from "../../../packages/gateway/src/compiled/installed-authority.ts";

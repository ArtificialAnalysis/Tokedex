// Build tooling and the explicit shipped-Worker boundary only. Never admit caller input here.
export { precomputeCompiledGroups, restoreBuildValidatedCompiledGroups, type PrecomputedCompiledGroups } from '../catalogue/compiled-groups.js';
export { admitInstalledRouters, type InstalledRouterAuthority } from '../catalogue/compiled-groups.js';

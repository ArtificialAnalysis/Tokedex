// The workspaces model: "Workspaces & Policies", federated governance.
//
// An organisation is a flat set of workspaces (a project, a team, an app, an
// environment or a sandbox), among them the protected Default workspace.
// Each workspace authorizes keys inside the rules it inherits: the org layer,
// the guardrail the organisation sets for it, and its own rules, which its
// admins may only tighten. Roles are foundation role assignments: org roles
// at install scope, workspace roles scoped to a workspace, a contractor's
// ending with the assignment. Every change that reduces access is reviewed
// and applied only against the digest of that review; the same engine plans
// and applies the organisation's policy file.
//
// Written against the access contract alone; the service, the gate, identity
// and limits call it through these exports.

export { features } from './features.js';
export {
  inviteTargets,
  mapIdentityClaims,
  offboardingPlan,
  parseInviteTarget,
  parseOrgRoleMapping,
  providerMapsGroups,
  validateTransferTarget,
  type OrgRoleMapping,
} from './identity.js';
export { KEY_EXTENSION_FIELDS, keyOutsideLimits, keyWorkspace, personalKeyHolder, requestPolicy, secretHolderStanding, templateBudget, validateKeyWrite } from './keys.js';
export { DEFAULT_WORKSPACE_ID } from './model.js';
export { authorizeBudgetWrite, budgetReadResource, budgetResource, describeAttributionId, personResource, redactMoney, type AttributionName } from './money.js';
export {
  ROLE_IDS,
  SUPER_ROLE,
  WORKSPACE_ROLES,
  assignmentsAreAdminGrade,
  canSelfServeKey,
  grantsFor,
  grantsForIntents,
  roleScopeResource,
  syntheticActiveUser,
  userInScope,
  worksInWorkspace,
} from './roles.js';
export { WORKSPACE_ROUTE_ROWS } from './route-rows.js';
export { keyPreviewResource, workspaceResource, workspaceSpendResource } from './route-resources.js';
export { registerWorkspaceRoutes } from './routes.js';
export { type BindingsChange, type DeploymentPrice, type ReviewMode, type WorkspaceRouteContext, type WorkspaceRoutes } from './route-context.js';
export { WORKSPACE_ENTITY_KINDS, WORKSPACE_KIND, buildWorkspacesState, deniedModelsIn, openWorkspace, workspaceRolesOf, type WorkspacesSnapshot, type WorkspacesState, type WorkspacesStateInput } from './state.js';

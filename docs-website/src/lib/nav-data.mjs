/**
 * Runtime-neutral navigation + site data — the SINGLE source of truth shared by
 * BOTH the Next/TS app (`nav.ts` re-exports these with types) and the plain-node
 * build script (`scripts/generate-raw-md.mjs`, which can't import TS). Mirrors
 * the `lang-constants.ts` ↔ `language-script.tsx` pattern: keep the data here so
 * the sidebar/palette/pager and the generated llms.txt / sitemap can never drift.
 *
 * Plain ESM (allowJs) — no types, no "use client", importable from either runtime.
 */

/** Canonical, public docs origin (no trailing slash). Used for metadataBase,
 *  sitemap, robots, llms.txt absolute links, and per-page markdown alternates. */
import { CLI_REFERENCE_PAGES } from "./cli-reference-nav.mjs";

export const CANONICAL_URL = "https://tokedex.artificialanalysis.ai";

export const SITE_NAME = "Tokedex";
/** The latest stable release, shown in the header. Update it with the other release version pins in content/. */
export const SITE_VERSION = "v0.1.13";

/** One-line site summary — the llms.txt blockquote and layout meta description. */
export const SITE_DESCRIPTION =
  "Tokedex is the open-source router and token management gateway from Artificial Analysis. Route requests using benchmarks, track token usage and set budgets.";

export const GITHUB_URL = "https://github.com/ArtificialAnalysis/tokedex";

/**
 * Information architecture for the docs site. The site has three sections, the
 * gateway, the SDK and the CLI, in that order. Each section's sidebar shows its own
 * groups followed by the shared groups; a shared page (one in more than one sidebar)
 * shows the sidebar of the section the reader came from. Each group is an
 * eyebrow label (optionally collapsible) over { title, href } items, and the
 * order here drives the sidebar, breadcrumb and prev/next pager.
 */

/** Groups at the end of every sidebar. */
const SHARED_GROUPS = [
  {
    label: "Resources",
    items: [{ title: "For agents", href: "/for-agents" }],
  },
];

/**
 * The three sections. `groups` are the section's own groups; its sidebar is
 * those followed by SHARED_GROUPS. The gateway dashboard's in-app docs mirror
 * the gateway group labels, so change them together.
 */
export const SECTIONS = [
  {
    id: "gateway",
    title: "Gateway",
    href: "/gateway",
    groups: [
      {
        label: "Get started with the gateway",
        items: [
          { title: "Gateway overview", href: "/gateway" },
          { title: "Gateway quickstart", href: "/gateway/quickstart" },
        ],
      },
      {
        label: "Call the gateway",
        collapsible: true,
        items: [
          { title: "Connect your app", href: "/gateway/connect-your-app" },
          { title: "Connect a coding agent", href: "/gateway/coding-agents" },
          { title: "Find a model", href: "/gateway/models" },
          { title: "Errors, limits and request IDs", href: "/gateway/errors-and-limits" },
          { title: "API reference", href: "/gateway/api-reference" },
        ],
      },
      {
        label: "Access and spend",
        collapsible: true,
        items: [
          { title: "People and workspaces", href: "/gateway/people-and-workspaces" },
          { title: "API keys", href: "/gateway/api-keys" },
          { title: "Model access and limits", href: "/gateway/model-access-and-limits" },
          { title: "Budgets", href: "/gateway/budgets" },
          { title: "Budget alerts", href: "/gateway/budget-alerts" },
          { title: "Spend and usage", href: "/gateway/spend-and-usage" },
        ],
      },
      {
        label: "Models and providers",
        collapsible: true,
        items: [
          { title: "Provider credentials", href: "/gateway/provider-credentials" },
          { title: "Routers and fallback", href: "/gateway/router" },
          { title: "Your own model server", href: "/gateway/custom-models" },
        ],
      },
      {
        label: "Observe",
        collapsible: true,
        items: [
          { title: "Find and inspect a request", href: "/gateway/requests-and-sessions" },
          { title: "What the gateway records", href: "/gateway/recording-and-retention" },
          { title: "Export traces with OpenTelemetry", href: "/gateway/export-traces" },
        ],
      },
      {
        label: "Deploy and operate",
        collapsible: true,
        items: [
          { title: "Deploy to production", href: "/gateway/deploy" },
          { title: "HTTPS and reverse proxies", href: "/gateway/https" },
          { title: "Single sign-on", href: "/gateway/single-sign-on" },
          { title: "SCIM provisioning", href: "/gateway/scim-provisioning" },
          { title: "Workload identity", href: "/gateway/workload-identity" },
          { title: "Backup and restore", href: "/gateway/backup-restore" },
          { title: "Upgrades and migrations", href: "/gateway/upgrades" },
          { title: "Migrations with several replicas", href: "/gateway/migrations" },
          { title: "Recover dashboard access", href: "/gateway/recover-access" },
          { title: "Troubleshooting", href: "/gateway/troubleshooting" },
          { title: "Gateway commands", href: "/gateway/commands" },
        ],
      },
    ],
  },
  {
    id: "sdk",
    title: "SDK",
    href: "/sdk",
    groups: [
      {
        label: "Get started with the SDK",
        items: [
          { title: "SDK overview", href: "/sdk" },
          { title: "SDK quickstart", href: "/sdk/quickstart" },
        ],
      },
      {
        label: "Capabilities",
        collapsible: true,
        items: [
          { title: "Generate text", href: "/sdk/generate-text" },
          { title: "Stream a reply", href: "/sdk/streaming" },
          { title: "Structured output", href: "/sdk/structured-output" },
          { title: "Images and files", href: "/sdk/images-and-files" },
          { title: "Conversations", href: "/sdk/conversations" },
          { title: "Batch jobs", href: "/sdk/batch" },
        ],
      },
      {
        label: "Models and routing",
        collapsible: true,
        items: [
          { title: "Choose a model", href: "/sdk/models" },
          { title: "Translation between APIs", href: "/sdk/translation" },
          { title: "Custom models", href: "/sdk/custom-models" },
          { title: "Provider keys", href: "/sdk/provider-keys" },
          { title: "Workload identity", href: "/sdk/workload-identity" },
        ],
      },
      {
        label: "Production",
        collapsible: true,
        items: [
          { title: "Run through a gateway", href: "/sdk/gateway" },
          { title: "Errors, retries and timeouts", href: "/sdk/errors-and-retries" },
          { title: "Observability", href: "/sdk/observability" },
        ],
      },
      {
        label: "Your own router",
        collapsible: true,
        items: [
          { title: "Routes and failover", href: "/sdk/routes-and-failover" },
          { title: "Hooks and sinks", href: "/sdk/hooks-and-sinks" },
        ],
      },
    ],
  },
  {
    id: "cli",
    title: "CLI",
    href: "/cli",
    groups: [
      {
        label: "Get started with the CLI",
        items: [
          { title: "CLI overview", href: "/cli" },
          { title: "CLI quickstart", href: "/cli/quickstart" },
        ],
      },
      {
        label: "Use the CLI",
        items: [{ title: "Scripts and agents", href: "/cli/scripts-and-agents" }],
      },
      {
        // One page per top-level tdx command, generated with the pages by the CLI's docs:generate.
        label: "Command reference",
        collapsible: true,
        items: [{ title: "Command reference", href: "/cli/reference" }, ...CLI_REFERENCE_PAGES],
      },
    ],
  },
].map((section) => ({ ...section, groups: [...section.groups, ...SHARED_GROUPS] }));

/**
 * Every page once, in reading order: the home page, the gateway groups, the SDK
 * groups, the CLI groups, then the shared groups. A page listed in several sections stays in the
 * first group that lists it. Static routes, the sitemap, llms.txt, the CLI's
 * bundled guide and scripts/check-links.mjs read this list.
 */
export const NAV = (() => {
  const seen = new Set();
  const groups = [{ items: [{ title: "Overview", href: "/" }] }];
  const own = SECTIONS.flatMap((section) => section.groups.filter((group) => !SHARED_GROUPS.includes(group)));
  for (const group of [...own, ...SHARED_GROUPS]) {
    const items = group.items.filter((item) => !seen.has(item.href));
    for (const item of items) seen.add(item.href);
    if (items.length > 0) groups.push({ ...group, items });
  }
  return groups;
})();

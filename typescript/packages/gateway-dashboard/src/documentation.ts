export const PUBLIC_DOCUMENTATION_URL = 'https://tokedex.artificialanalysis.ai/';

/** Shared article inventory for the website sources and the embedded manual. */
export const DOCUMENTATION_MANIFEST = [
  { slug: 'quickstart', title: 'Gateway quickstart', description: 'Start the gateway on your own machine, connect a provider, send a first request and see what it cost.', section: 'Get started with the gateway', source: 'docs-website/content/gateway/quickstart.md' },
  { slug: 'connect-your-app', title: 'Connect your app', description: 'Keep the OpenAI SDK, the Anthropic SDK, curl or the Tokedex SDK, and send its requests through the gateway by changing the base URL, API key and model ID.', section: 'Call the gateway', source: 'docs-website/content/gateway/connect-your-app.md' },
  { slug: 'coding-agents', title: 'Connect a coding agent', description: 'Point Claude Code, Codex, Copilot, Cursor or another coding agent at the gateway with the setup the dashboard generates, check that it works and fix what goes wrong.', section: 'Call the gateway', source: 'docs-website/content/gateway/coding-agents.md' },
  { slug: 'models', title: 'Find a model', description: 'List the model IDs your API key can call on your client\'s API, read what each row says, see which model answered a request, and find out why a model is missing or refused.', section: 'Call the gateway', source: 'docs-website/content/gateway/models.md' },
  { slug: 'errors-and-limits', title: 'Errors, limits and request IDs', description: 'Tell an error worth retrying from one that is not, know what a rate limit, a spent budget and a failed stream send back, and label requests so they are easy to find later.', section: 'Call the gateway', source: 'docs-website/content/gateway/errors-and-limits.md' },
  { slug: 'api-reference', title: 'API reference', description: 'Look up the gateway\'s endpoints for each client API, where your API key goes, the headers the gateway reads and returns, and what it does with each request field.', section: 'Call the gateway', source: 'docs-website/content/gateway/api-reference.md' },
  { slug: 'embedding-gateway', title: 'Embedding the gateway', description: 'Wrap the gateway in a parent Hono app to add middleware, or call its Responses handler in-process without a listening server.', section: 'Call the gateway', source: 'docs/embedding-gateway.md' },
  { slug: 'people-and-workspaces', title: 'People and workspaces', description: 'Invite people with a role, keep each team\'s or project\'s keys and spend in its own workspace, and change, pause or remove access.', section: 'Access and spend', source: 'docs-website/content/gateway/people-and-workspaces.md' },
  { slug: 'api-keys', title: 'API keys', description: 'Create an API key for each app or person, find the keys that need attention, rotate, disable or revoke them, and give scripts an admin key.', section: 'Access and spend', source: 'docs-website/content/gateway/api-keys.md' },
  { slug: 'model-access-and-limits', title: 'Model access and limits', description: 'Choose which workspaces can call each model and provider, cap how long keys live and how fast they call, and review a change before it takes access away.', section: 'Access and spend', source: 'docs-website/content/gateway/model-access-and-limits.md' },
  { slug: 'budgets', title: 'Budgets', description: 'Cap what a key, a person, a workspace, the organisation or a model spends, and know what callers get back when a budget is used up.', section: 'Access and spend', source: 'docs-website/content/gateway/budgets.md' },
  { slug: 'budget-alerts', title: 'Budget alerts', description: 'Know when spend crosses a budget\'s thresholds, read alerts in the dashboard or from a script, send them by email, and check what was delivered.', section: 'Access and spend', source: 'docs-website/content/gateway/budget-alerts.md' },
  { slug: 'spend-and-usage', title: 'Spend and usage', description: 'Read what each workspace, key, person and model spent in a month, and explore calls, tokens and cost over any time range.', section: 'Access and spend', source: 'docs-website/content/gateway/spend-and-usage.md' },
  { slug: 'provider-credentials', title: 'Provider credentials', description: 'Save the API keys the gateway uses to call each provider, supply them through the environment instead, check which are set, replace one and keep them safe.', section: 'Models and providers', source: 'docs-website/content/gateway/provider-credentials.md' },
  { slug: 'router', title: 'Routers and fallback', description: 'Create a model ID that sends each request to one of several models and falls back to the next when one fails, and manage the built-in routers.', section: 'Models and providers', source: 'docs-website/content/gateway/router.md' },
  { slug: 'custom-models', title: 'Your own model server', description: 'Serve a model from your own server under a model ID you choose, test it before it serves, and serve any model under an ID of your own.', section: 'Models and providers', source: 'docs-website/content/gateway/custom-models.md' },
  { slug: 'requests-and-sessions', title: 'Find and inspect a request', description: 'Find a request by the ID a caller sends you, see which provider and model served it, what it cost and why it failed, and follow a session of related requests.', section: 'Observe', source: 'docs-website/content/gateway/requests-and-sessions.md' },
  { slug: 'recording-and-retention', title: 'What the gateway records', description: 'Know what the gateway records for each request, turn text capture on, set how long traces are kept, keep content private, check that recording works, and review the audit log.', section: 'Observe', source: 'docs-website/content/gateway/recording-and-retention.md' },
  { slug: 'export-traces', title: 'Export traces with OpenTelemetry', description: 'Send a span for every request the gateway serves to your own OpenTelemetry collector or to a service such as Braintrust, Datadog or Langfuse.', section: 'Observe', source: 'docs-website/content/gateway/export-traces.md' },
  { slug: 'deploy', title: 'Deploy to production', description: 'Run the gateway in production on Kubernetes with the Helm chart and managed Postgres and Redis, and check that it is ready.', section: 'Deploy and operate', source: 'docs-website/content/gateway/deploy.md' },
  { slug: 'https', title: 'HTTPS and reverse proxies', description: 'Serve the gateway over HTTPS through a Kubernetes ingress or NGINX, set its public URL and trusted proxies, and check that sign-in and streaming work through the proxy.', section: 'Deploy and operate', source: 'docs-website/content/gateway/https.md' },
  { slug: 'single-sign-on', title: 'Single sign-on', description: 'Connect an OpenID Connect identity provider to the gateway, check it and test sign-in, map groups to roles, then require single sign-on.', section: 'Deploy and operate', source: 'docs-website/content/gateway/single-sign-on.md' },
  { slug: 'scim-provisioning', title: 'SCIM provisioning', description: 'Let your identity provider create, update and disable gateway accounts over SCIM 2.0, then rotate or revoke its token.', section: 'Deploy and operate', source: 'docs-website/content/gateway/scim-provisioning.md' },
  { slug: 'workload-identity', title: 'Workload identity', description: 'Run the gateway on a host or in a container and exchange a token file for short-lived Amazon Bedrock, OpenAI, Anthropic or Google Vertex AI credentials.', section: 'Deploy and operate', source: 'docs-website/content/gateway/workload-identity.md' },
  { slug: 'backup-restore', title: 'Backup and restore', description: 'Back up the gateway\'s state, restore it into a clean place, and check the result before clients return.', section: 'Deploy and operate', source: 'docs-website/content/gateway/backup-restore.md' },
  { slug: 'upgrades', title: 'Upgrades and migrations', description: 'Move the gateway to a new release, check its model catalogue change before the running gateway stops, approve the change when it asks, and go back when an upgrade fails.', section: 'Deploy and operate', source: 'docs-website/content/gateway/upgrades.md' },
  { slug: 'migrations', title: 'Migrations with several replicas', description: 'Apply a release\'s database migrations as a step of the upgrade, with every gateway replica stopped, when the gateway runs more than one replica on Postgres.', section: 'Deploy and operate', source: 'docs-website/content/gateway/migrations.md' },
  { slug: 'recover-access', title: 'Recover dashboard access', description: 'Get back into the dashboard after a refused address, a failed sign-in, a lost master key, password pepper, verifier root or key-encryption key, or unreadable configuration.', section: 'Deploy and operate', source: 'docs-website/content/gateway/recover-access.md' },
  { slug: 'troubleshooting', title: 'Troubleshooting', description: 'Find the symptom you see on a running gateway, its cause and the fix, and what to put in a report.', section: 'Deploy and operate', source: 'docs-website/content/gateway/troubleshooting.md' },
  { slug: 'commands', title: 'Gateway commands', description: 'Look up each command the gateway runs on its own state, with its flags, the fields it prints, its exit codes and the settings it reads.', section: 'Deploy and operate', source: 'docs-website/content/gateway/commands.md' },
] as const;

export type DocumentationSlug = (typeof DOCUMENTATION_MANIFEST)[number]['slug'];
export type DocumentationSection = (typeof DOCUMENTATION_MANIFEST)[number]['section'];

/** One view switch of a page, in the contract's words; the first option is the page's default. */
export interface DocumentationViewSwitch {
  /** `lang`, or a switch key of the site's view table (`api`, `client`, `interface`, `platform`). */
  key: string;
  /** The label the view bar shows, such as "Client". */
  label: string;
  options: { id: string; label: string }[];
}

/** The view a heading, block or inline piece belongs to: every listed key must match one of its ids. */
export type DocumentationViewConditions = Record<string, string[]>;

export interface DocumentationHeading {
  id: string;
  /** The heading's words in the page's default view. */
  text: string;
  level: number;
  /** Present when the heading sits in a view block: it is listed only in that view. */
  when?: DocumentationViewConditions;
  /** Present when the heading holds an inline view form, so its listing follows the view. */
  content?: DocumentationNode[];
}

export type DocumentationNode = { text: string } | {
  tag: string;
  attributes: Record<string, string>;
  children: DocumentationNode[];
};

export interface DocumentationArticle {
  slug: DocumentationSlug;
  title: string;
  description: string;
  section: DocumentationSection;
  /** The page's view switches, Language first when shown; empty for a page with one view. */
  views: DocumentationViewSwitch[];
  html: string;
  content: DocumentationNode[];
  headings: DocumentationHeading[];
  /** All article text in every view, including table cells and code examples. */
  text: string;
}

export type DocumentationSearchEntry = Pick<DocumentationArticle, 'slug' | 'title' | 'description' | 'section' | 'text'>;

export function docHref(slug: DocumentationSlug, anchor?: string, platform?: string): string {
  return `/docs/${slug}/${platform ? `?platform=${encodeURIComponent(platform)}` : ''}${anchor ? `#${encodeURIComponent(anchor.replace(/^#/, ''))}` : ''}`;
}

function normalizeSearch(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Match every query word across the full article; prefer titles, then descriptions. */
export function searchDocumentation<T extends DocumentationSearchEntry>(
  articles: readonly T[],
  query: string,
): T[] {
  const words = normalizeSearch(query).trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...articles];
  return articles
    .map((article, order) => {
      const title = normalizeSearch(article.title);
      const description = normalizeSearch(article.description);
      const text = normalizeSearch(article.text);
      let score = 0;
      for (const word of words) {
        if (title.includes(word)) score += 20;
        else if (description.includes(word)) score += 8;
        else if (text.includes(word)) score += 1;
        else return { article, order, score: 0 };
      }
      return { article, order, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map(({ article }) => article);
}

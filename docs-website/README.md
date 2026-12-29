# Tokedex docs site

The documentation website for **Tokedex** — a Next.js (App Router) + Tailwind v4
app that renders the Markdown sources in `content/`.

## Stack

- **Next.js (App Router)** + **React 19** + **TypeScript**
- **Tailwind v4** (`@theme` design tokens in `src/app/globals.css`)
- **next-mdx-remote-client** (RSC) compiling `content/**/*.md`
- **Shiki / rehype-pretty-code** with the branded always-dark code theme
- **Mermaid** for diagrams
- **next/font** self-hosting Newsreader (serif), Inter (sans), JetBrains Mono (mono)
- Class-based light/dark with a no-flash inline script

## Getting started

```bash
pnpm install
pnpm dev      # http://localhost:3939
```

> This app is **self-contained** with its own `package.json` + lockfile. It is
> intentionally **not** part of the `typescript/` pnpm workspace.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Dev server on **port 3939** |
| `pnpm build` | Production build (statically generates all pages) |
| `pnpm start` | Serve the production build on port 3939 |
| `pnpm lint` | ESLint (flat config, `eslint-config-next`) |
| `pnpm ts-check` | Type-check with `tsc --noEmit` |

## Deploy with Vercel

Use the existing Vercel project for `tokedex.artificialanalysis.ai`. In Git
settings, connect `ArtificialAnalysis/Tokedex` and set the production branch to
`main`. In Build and Deployment, set the root directory to `docs-website`, the
framework preset to Next.js, and the Node.js version to 24.x. Use `pnpm i` to
install and `pnpm build` to run the site's publication checks and build the
documentation. Enable **Include source files outside of the Root Directory** so
the publication checks can read repository-level inputs.

Vercel's GitHub integration builds previews from pull requests and deploys
`main` to the custom domain. While the site is internal, use Vercel
Authentication with **All Deployments** so both previews and the custom domain
require sign-in.
[Vercel's GitHub integration guide](https://vercel.com/docs/git/vercel-for-github)

## Project layout

```
content/            Markdown sources (mirrors the docs IA)
src/app/            App Router routes + globals.css (design tokens)
src/app/[...slug]/  Catch-all renderer for every doc page
src/components/      App shell + MDX component overrides
src/lib/            Content loader, nav/IA model, MDX pipeline, Shiki theme
```

## Editing content

Write every page to [STYLE.md](STYLE.md): its page types, voice, vocabulary and example values apply to the website and to the manual pages that ship inside the dashboard.

The guides in `content/sdk/` and `content/gateway/` show one view at a time: a language and an API on SDK guides, and a client, an interface (dashboard or HTTP API) or a platform on gateway guides. A reader picks them in the bar at the top of the page, and `:::when` blocks and `[[…]]` inline variants in the Markdown decide what each view shows. STYLE.md has the syntax and the page rules; `src/lib/views.mjs` implements them.

CI compiles every `python`, `rust` and `ts` code block against the SDKs. A block that can't compile opts out with a fence attribute: `check=signature` for an API shape, `check=command` for a shell command in a language tab, or `check=skip` with a reasoned row in the upstream sample skip list. The upstream harness supplies common bindings such as `router` and checks each language separately. These attributes are removed from the published pages.

The CLI's command reference, `content/cli/reference/`, has one page per top-level `tdx` command. The pages and sidebar list in `src/lib/cli-reference-nav.mjs` are generated from the CLI's command schema. After changing the CLI's help, regenerate them from `typescript/` with `pnpm exec vitest run packages/cli/src/reference-docs.test.ts -u` or `pnpm --filter @tokedex/cli docs:generate`.

Pages live in `content/` as Markdown with `title` / `description` frontmatter.
The navigation tree, breadcrumb, prev/next pager, and command-palette index are
driven by `src/lib/nav-data.mjs` (re-exported by `nav.ts`). The site has three
sections, Gateway, SDK and CLI, each with its own sidebar: register a new page in one
group of `SECTIONS` there, or in a shared group to list it in every sidebar. Match
the navigation label to the source's frontmatter title.

The Gateway guides in `content/gateway/` also ship inside the gateway dashboard at `/docs/`. The article inventory is
`typescript/packages/gateway-dashboard/src/documentation.ts`. The dashboard build
generates its static articles and local full-text search index from these
sources, with the same view switches as the site: it reads the view markup with
`src/lib/views.mjs`. Edit the Markdown source, then rebuild the dashboard; do not
edit its ignored generated files. Embedded article links and anchors are checked
during the build. The manual describes the TypeScript self-hosted gateway.

To check the deployment recipes, build the TypeScript gateway dependencies and
the image in `docker/gateway.Dockerfile`, then run from `typescript/`:

```bash
TOKEDEX_TEST_GATEWAY_IMAGE=your-local-gateway-image \
  corepack pnpm --filter @tokedex/gateway-dashboard test:operations
```

The smoke tests use synthetic credentials and disposable Docker resources. They
require Linux host networking and OpenSSL and test local/shared backup and
restore, access recovery, and the manual's NGINX HTTPS configuration. The Compose
workflow runs them in its Docker artifact lane.

The operational recipes assume planned downtime where stated. Keep detailed
provider and identity schema references in their existing tested sources rather
than copying field tables into a guide. Register a new Gateway page in the
embedded inventory as well as the public navigation, and keep titles consistent
across both.

Tests pin some content, so check these before you rename a heading or move a page:

- **Links.** `pnpm check:links` (part of `pnpm build`) fails on an internal link or anchor that does not resolve, a page missing from `nav-data.mjs`, a navigation label that differs from the page title, or an error `docsPath` without a page. The site has no redirects.
- **Gateway pages.** The frontmatter `title` must equal the title in the dashboard inventory and in `nav-data.mjs`. The dashboard links to many of their headings; its build fails on a missing one, and `build-documentation.test.mjs` checks every heading the dashboard links to.
- **`for-agents.md`.** The CLI bundles its `## Quickstart — SDK` and `## Quickstart — gateway` sections by name. After editing the page or `nav-data.mjs`, run `pnpm --filter @tokedex/cli guide:generate` from `typescript/`.

The dashboard screenshots in `public/images/dashboard/` come from a disposable gateway with seeded data and a fake provider. To retake them after a dashboard change, run from `typescript/`:

```bash
pnpm build:gateway-dashboard && pnpm build:refs
TOKEDEX_TEST_CHROMIUM="<path to Chrome or Chromium>" node --import tsx packages/gateway-dashboard/scripts/docs-screenshots.mjs
```

Reference an image with a site path, such as `![alt text](/images/dashboard/api-keys.png)`. The manual embedded in the dashboard leaves site-path images out.

Before publishing an operations recipe, exercise it against disposable state.
Restore tests must preserve split configuration, access/spend, traces, audit,
custody, password peppers and unwritten spend together. A clean Markdown build
does not prove a recovery command, proxy or identity integration works. Use fake
upstreams and the local identity fixture for credential-free checks; real
provider or identity-account operations require their own authorization.

import { readSiteVersion } from "./src/lib/site-version.mjs";

/** @type {import('next').NextConfig} */
const nextConfig = {
  // The header badge: the latest stable release tag in this checkout, inlined at build time. Empty means no badge.
  env: { TOKEDEX_SITE_VERSION: readSiteVersion() ?? "" },
  // MDX is compiled at runtime via next-mdx-remote-client/rsc, so no withMDX wrapper is needed.
  // Shiki (used by rehype-pretty-code) ships large grammar/theme bundles; keep it
  // external to the server build so highlighting runs cleanly during prerender.
  serverExternalPackages: ["shiki"],
};

export default nextConfig;

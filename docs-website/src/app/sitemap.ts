import type { MetadataRoute } from "next";
import { getStaticSlugs } from "@/lib/content";
import { CANONICAL_URL } from "@/lib/nav";

/**
 * Statically-generated sitemap over every existing page (home + all content
 * slugs), on the canonical origin. `/for-agents` and any future page appear
 * automatically once its content file lands.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const slugs = await getStaticSlugs();
  const paths = ["/", ...slugs.map((s) => `/${s.join("/")}`)];
  return paths.map((p) => ({
    url: p === "/" ? `${CANONICAL_URL}/` : `${CANONICAL_URL}${p}`,
    changeFrequency: "weekly",
    priority: p === "/" ? 1 : 0.7,
  }));
}

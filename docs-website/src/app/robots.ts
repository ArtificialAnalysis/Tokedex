import type { MetadataRoute } from "next";
import { CANONICAL_URL } from "@/lib/nav";

/** Allow all crawlers; advertise the canonical sitemap. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/" }],
    sitemap: `${CANONICAL_URL}/sitemap.xml`,
    host: CANONICAL_URL,
  };
}

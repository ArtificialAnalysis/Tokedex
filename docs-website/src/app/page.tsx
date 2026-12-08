import type { Metadata } from "next";
import { Hero } from "@/components/hero";
import { AgentStart } from "@/components/agent-start";
import { SectionCards } from "@/components/section-cards";
import { JobLinks } from "@/components/job-links";
import { FeatureCards } from "@/components/feature-cards";
import { Contribute } from "@/components/contribute";

export const metadata: Metadata = {
  alternates: {
    canonical: "/",
    // machine-readable Markdown twin of the home page (served at /index.md)
    types: { "text/markdown": "/index.md" },
  },
};

/**
 * The home page is built from components, not rendered from content/index.md.
 * That file is the page's Markdown twin for the search index, agents and the
 * CLI's bundled guide. Keep its copy and heading anchors in sync with the
 * rendered sections.
 */
export default function Home() {
  return (
    <div className="home">
      <Hero />
      <div className="home-section">
        <AgentStart />
      </div>
      <div className="home-section">
        <SectionCards />
      </div>
      <div className="home-section">
        <JobLinks />
      </div>
      <div className="home-section">
        <FeatureCards />
      </div>
      <div className="home-section home-last">
        <Contribute />
      </div>
    </div>
  );
}

import Link from "next/link";
import { ArrowRight } from "lucide-react";

/** Entry points by what the reader came to do, in the order the gateway guides group them. */
const JOBS = [
  {
    title: "Connect an app",
    desc: "Keep your OpenAI or Anthropic client and point it at the gateway.",
    href: "/gateway/connect-your-app",
  },
  {
    title: "Connect a coding agent",
    desc: "Set up Claude Code, Codex, Cursor and others from the dashboard.",
    href: "/gateway/coding-agents",
  },
  {
    title: "Manage keys and budgets",
    desc: "Issue API keys, invite people and cap what each team spends.",
    href: "/gateway/api-keys",
  },
  {
    title: "Deploy to production",
    desc: "Run the gateway on Kubernetes with the Helm chart.",
    href: "/gateway/deploy",
  },
];

export function JobLinks() {
  return (
    <section id="start-with-your-job" aria-labelledby="home-jobs">
      <h2 className="home-heading" id="home-jobs">
        Start with your job
      </h2>
      <nav className="job-grid" aria-label="Start with your job">
        {JOBS.map(({ title, desc, href }) => (
          <Link key={href} href={href} className="job-card">
            <span className="job-title">
              {title}
              <ArrowRight size={14} aria-hidden />
            </span>
            <span className="job-desc">{desc}</span>
          </Link>
        ))}
      </nav>
    </section>
  );
}

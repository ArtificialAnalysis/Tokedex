import Link from "next/link";
import { Activity, Braces, ChartColumn, GitBranch, Plug, Users } from "lucide-react";

/** Six features; the guide each links to has the detail. */
const FEATURES = [
  {
    icon: Plug,
    title: "One interface to use any model in any agent",
    desc: "Use OpenAI Chat Completions, OpenAI Responses or Anthropic's Messages API with any model. Use your agent, whether a custom agent or Claude Code, with any model. You can now use GPT-6.2 Astra or Gemini 4 Neon in Claude Code.",
    href: "/gateway/coding-agents",
  },
  {
    icon: ChartColumn,
    title: "Routing on Artificial Analysis benchmarks",
    desc: "Use Artificial Analysis intelligence, speed and cost benchmarks to automatically pick the best model for your constraints, such as the cheapest model scoring 50+ on the Intelligence Index.",
    href: "/gateway/router#built-in-routers",
  },
  {
    icon: Activity,
    title: "Observability so you can measure and improve your agents",
    desc: "Track and inspect traces to debug and improve your agents, with no data sent to a third party.",
    href: "/gateway/requests-and-sessions",
  },
  {
    icon: Users,
    title: "Cost controls and team management",
    desc: "Set spend budgets and alerts, scope API keys, enable SSO and organise teams into workspaces.",
    href: "/gateway/people-and-workspaces",
  },
  {
    icon: GitBranch,
    title: "Retries and fallback",
    desc: "Increase availability with smart retries and fallback models to ensure your agents don't go down.",
    href: "/sdk/routes-and-failover",
  },
  {
    icon: Braces,
    title: "SDKs for Python, TypeScript and Rust",
    desc: "Call models from your own code with streaming, structured output and tool calling, directly or through your gateway. Plain HTTP and curl work too.",
    href: "/sdk",
  },
];

export function FeatureCards() {
  return (
    <section id="what-it-does" aria-labelledby="home-features">
      <h2 className="home-heading" id="home-features">
        What it does
      </h2>
      <div className="feature-grid">
        {FEATURES.map(({ icon: Icon, title, desc, href }) => (
          <Link key={title} href={href} className="feature-card">
            <span className="feature-icon" aria-hidden>
              <Icon size={18} />
            </span>
            <span className="feature-text">
              <span className="feature-title">{title}</span>
              <span className="feature-desc">{desc}</span>
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}

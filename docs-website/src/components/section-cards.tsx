import Link from "next/link";
import { ArrowRight } from "lucide-react";

/**
 * The home page's two ways to use the product, Gateway first, each with what it
 * is, what it gives you and where to start. The gateway panel carries a
 * dashboard screenshot, since the dashboard is most of what a reader gets.
 */
export function SectionCards() {
  return (
    <section className="way-grid" aria-label="Gateway and SDK">
      <div id="gateway" className="way-panel way-gateway">
        <div className="way-copy">
          <h2 className="way-title">Gateway</h2>
          <p className="way-desc">
            A self-hosted server between your applications and the providers. It holds the provider credentials, and
            clients call it with API keys you issue.
          </p>
          <ul className="way-points">
            <li>
              Works with the Tokedex SDK, any OpenAI or Anthropic client, and coding agents such as Claude Code, Codex and
              Cursor.
            </li>
            <li>Gives each team a workspace with its own API keys, roles and budgets.</li>
            <li>Records a trace of every request, with its model, tokens, latency and cost.</li>
          </ul>
          <p className="way-links">
            <Link href="/gateway/quickstart" className="way-link-primary">
              Gateway quickstart
              <ArrowRight size={14} aria-hidden />
            </Link>
            <Link href="/gateway">Overview</Link>
            <Link href="/cli">CLI</Link>
          </p>
        </div>
        <div className="way-shot">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/images/dashboard/spend-budgets.png"
            alt="The gateway dashboard's Spend & budgets page, with a workspace's spend this month against its budget and spend per day by API key"
            width={2560}
            height={1720}
            loading="lazy"
            decoding="async"
          />
        </div>
      </div>
      <div id="sdk" className="way-panel">
        <div className="way-copy">
          <h2 className="way-title">SDK</h2>
          <p className="way-desc">
            A library that calls the providers from your own process, with provider keys read from your environment.
          </p>
          <ul className="way-points">
            <li>For TypeScript, Python and Rust.</li>
            <li>The same code runs through a gateway when you change the line that creates the Router.</li>
            <li>Build a router from your own routes, with hooks and sinks.</li>
          </ul>
          <p className="way-links">
            <Link href="/sdk/quickstart" className="way-link-primary">
              SDK quickstart
              <ArrowRight size={14} aria-hidden />
            </Link>
            <Link href="/sdk">Overview</Link>
          </p>
        </div>
      </div>
    </section>
  );
}

import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { GitHubIcon } from "./icons";
import { CodeTabs } from "./code-tabs";
import { SampleSwitch } from "./sample-switch";
import { highlightToHtml } from "@/lib/highlight";
import { sample } from "@/lib/samples";
import { GITHUB_URL } from "@/lib/nav";

const CONNECT = "gateway/connect-your-app.md";
const GATEWAY_QUICKSTART = "gateway/quickstart.md";
const SDK_QUICKSTART = "sdk/quickstart.md";

/** A sample's printed output, shown under its code. */
function Output({ text }: { text: string }) {
  return (
    <div className="hero-output">
      <span className="hero-output-label">Output</span>
      <pre>{text}</pre>
    </div>
  );
}

export async function Hero() {
  // Every sample comes from a guide, where CI compiles it (src/lib/samples.ts).
  const gateway = {
    // the quickstart's first shell block: clone the repository and start it with Docker
    start: sample(GATEWAY_QUICKSTART, "bash"),
    tokedex: sample(CONNECT, "ts", { tab: "connect-tokedex" }),
    openai: sample(CONNECT, "ts", { tab: "connect-openai" }),
    anthropic: sample(CONNECT, "ts", { tab: "connect-anthropic" }),
    curl: sample(CONNECT, "bash"),
    output: sample(CONNECT, "text", { after: { lang: "python", tab: "connect-openai" } }),
  };
  const sdk = {
    ts: sample(SDK_QUICKSTART, "ts", { tab: "qs-call-chat" }),
    py: sample(SDK_QUICKSTART, "python", { tab: "qs-call-chat" }),
    rust: sample(SDK_QUICKSTART, "rust", { tab: "qs-call-chat" }),
    output: sample(SDK_QUICKSTART, "text", { after: { lang: "rust", tab: "qs-call-gemini" } }),
  };
  const [startHtml, tokedexHtml, openaiHtml, anthropicHtml, curlHtml, tsHtml, pyHtml, rustHtml] = await Promise.all([
    highlightToHtml(gateway.start, "bash"),
    highlightToHtml(gateway.tokedex, "ts"),
    highlightToHtml(gateway.openai, "ts"),
    highlightToHtml(gateway.anthropic, "ts"),
    highlightToHtml(gateway.curl, "bash"),
    highlightToHtml(sdk.ts, "ts"),
    highlightToHtml(sdk.py, "python"),
    highlightToHtml(sdk.rust, "rust"),
  ]);

  return (
    <section className="hero">
      <div className="hero-copy">
        <p className="eyebrow hero-eyebrow">Tokedex</p>
        <h1 className="hero-title">An open-source token router by Artificial Analysis</h1>
        <p className="hero-sub">
          Route, observe and budget requests to language models from your apps, coding agents and team across every
          provider.
        </p>
        <ul className="hero-points">
          <li>
            <strong>Provider knowledge.</strong> Each model&apos;s price, limits and capabilities, and routing by
            Artificial Analysis benchmarks.
          </li>
          <li>
            <strong>Observability, spend and budgets.</strong> For one person, a team or an enterprise.
          </li>
          <li>
            <strong>Open source.</strong> Run the gateway as a container in your cloud, or use the SDK in your code.
          </li>
        </ul>
        <div className="hero-cta">
          <Link href="/gateway/quickstart" className="btn btn-primary">
            Run the gateway
            <ArrowRight size={16} aria-hidden />
          </Link>
          <Link href="/sdk/quickstart" className="btn btn-secondary">
            Use the SDK
          </Link>
          <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className="hero-link">
            <GitHubIcon size={16} />
            GitHub
          </a>
        </div>
      </div>
      <div className="hero-code">
        <SampleSwitch
          label="Choose the gateway or the SDK"
          panels={[
            {
              id: "gateway",
              label: "Gateway",
              caption: "Start the gateway, then call it with an API key you create in its dashboard.",
              content: (
                <>
                  <CodeTabs tabs={[{ label: "Shell", lang: "shell", html: startHtml, raw: gateway.start }]} />
                  {/* clients, not SDK languages: none of these tabs joins the
                      site-wide language preference */}
                  <CodeTabs
                    tabs={[
                      { label: "Tokedex SDK", lang: "tokedex", html: tokedexHtml, raw: gateway.tokedex },
                      { label: "OpenAI SDK", lang: "openai", html: openaiHtml, raw: gateway.openai },
                      { label: "Anthropic SDK", lang: "anthropic", html: anthropicHtml, raw: gateway.anthropic },
                      { label: "curl", lang: "curl", html: curlHtml, raw: gateway.curl },
                    ]}
                  />
                  <Output text={gateway.output} />
                </>
              ),
            },
            {
              id: "sdk",
              label: "SDK",
              caption: "Make the same call from your own code, with provider keys from your environment.",
              content: (
                <>
                  <CodeTabs
                    tabs={[
                      { label: "TypeScript", lang: "ts", syncable: true, html: tsHtml, raw: sdk.ts },
                      { label: "Python", lang: "py", syncable: true, html: pyHtml, raw: sdk.py },
                      { label: "Rust", lang: "rust", syncable: true, html: rustHtml, raw: sdk.rust },
                    ]}
                  />
                  <Output text={sdk.output} />
                </>
              ),
            },
          ]}
        />
        <p className="hero-code-note">These samples call a provider and can incur charges.</p>
      </div>
    </section>
  );
}

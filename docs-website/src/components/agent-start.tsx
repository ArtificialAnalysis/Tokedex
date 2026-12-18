import Link from "next/link";
import { CodeTabs } from "./code-tabs";
import { highlightToHtml } from "@/lib/highlight";
import { sample } from "@/lib/samples";

const HOME = "index.md";

/** Install the CLI and hand a coding agent one prompt. Mirrors "Start with your agent" in content/index.md, which holds both blocks. */
export async function AgentStart() {
  const install = sample(HOME, "bash");
  const prompt = sample(HOME, "text");
  const [installHtml, promptHtml] = await Promise.all([highlightToHtml(install, "bash"), highlightToHtml(prompt, "text")]);
  return (
    <section className="agent-start" id="start-with-your-agent" aria-labelledby="home-agent">
      <h2 className="home-heading" id="home-agent">
        Start with your agent
      </h2>
      <p className="home-text">
        Install the <Link href="/cli">CLI</Link>, then paste this prompt into your coding agent, such as Claude Code or
        Codex:
      </p>
      <div className="agent-start-steps">
        <CodeTabs tabs={[{ label: "Shell", lang: "shell", html: installHtml, raw: install }]} />
        <CodeTabs tabs={[{ label: "Prompt", lang: "text", html: promptHtml, raw: prompt }]} />
      </div>
      <p className="home-text">
        The agent starts the gateway and sets it up. You read the master key, sign in to the dashboard and approve the
        agent&apos;s sign-in in your browser yourself, so the agent never sees the master key or your provider key.{" "}
        <Link href="/for-agents#set-up-a-gateway-for-a-person">Set up a gateway for a person</Link> lists every step it
        takes.
      </p>
    </section>
  );
}

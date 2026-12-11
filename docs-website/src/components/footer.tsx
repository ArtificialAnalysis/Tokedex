import Link from "next/link";
import { GitHubIcon } from "./icons";
import { GITHUB_URL, SITE_NAME } from "@/lib/nav";

type Col = { heading: string; links: { label: string; href: string; external?: boolean }[] };

const COLUMNS: Col[] = [
  {
    heading: "Gateway",
    links: [
      { label: "Gateway overview", href: "/gateway" },
      { label: "Gateway quickstart", href: "/gateway/quickstart" },
      { label: "Deploy to production", href: "/gateway/deploy" },
    ],
  },
  {
    heading: "SDK",
    links: [
      { label: "SDK overview", href: "/sdk" },
      { label: "SDK quickstart", href: "/sdk/quickstart" },
    ],
  },
  {
    heading: "Resources",
    links: [
      { label: "For agents", href: "/for-agents" },
      { label: "GitHub", href: GITHUB_URL, external: true },
    ],
  },
  {
    heading: "Community",
    links: [
      { label: "Issues", href: `${GITHUB_URL}/issues`, external: true },
      { label: "Contributing", href: `${GITHUB_URL}/blob/main/CONTRIBUTING.md`, external: true },
      { label: "Code of Conduct", href: `${GITHUB_URL}/blob/main/CODE_OF_CONDUCT.md`, external: true },
    ],
  },
  {
    heading: "Legal",
    links: [{ label: "MIT License", href: `${GITHUB_URL}/blob/main/LICENSE`, external: true }],
  },
];

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="footer-inner">
        <div className="footer-cols">
          {COLUMNS.map((col) => (
            <nav key={col.heading} aria-label={col.heading}>
              <p className="footer-heading">{col.heading}</p>
              <ul>
                {col.links.map((l) => (
                  <li key={l.label}>
                    {l.external ? (
                      <a href={l.href} target="_blank" rel="noopener noreferrer">
                        {l.label}
                      </a>
                    ) : (
                      <Link href={l.href}>{l.label}</Link>
                    )}
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
        <div className="footer-bottom">
          <span className="footer-word">{SITE_NAME}</span>
          <span className="footer-meta">
            MIT licensed · Built by{" "}
            <a href="https://artificialanalysis.ai" target="_blank" rel="noopener noreferrer">
              Artificial Analysis
            </a>
          </span>
          <a
            className="footer-gh"
            href={GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Tokedex on GitHub"
          >
            <GitHubIcon size={16} />
            <span>GitHub</span>
          </a>
        </div>
      </div>
    </footer>
  );
}

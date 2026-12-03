import { ArrowUpRight } from "lucide-react";
import { GITHUB_URL } from "@/lib/nav";

/** Where each kind of contribution goes on GitHub; the cards share the job cards' style. */
const LINKS = [
  {
    title: "Open an issue",
    desc: "Report a bug, request a feature or point out a problem in the docs.",
    href: `${GITHUB_URL}/issues/new`,
  },
  {
    title: "Read the contributing guide",
    desc: "See what to include so an issue can be acted on.",
    href: `${GITHUB_URL}/blob/main/CONTRIBUTING.md`,
  },
  {
    title: "Report a vulnerability",
    desc: "Report a security problem privately, as the security policy describes.",
    href: `${GITHUB_URL}/blob/main/SECURITY.md`,
  },
];

/** How to contribute: issues, not pull requests. Mirrors "Contribute" in content/index.md. */
export function Contribute() {
  return (
    <section id="contribute" aria-labelledby="home-contribute">
      <h2 className="home-heading" id="home-contribute">
        Contribute
      </h2>
      <p className="home-text contribute-lede">
        Tokedex does not accept pull requests, so an issue is the way to suggest a change.
      </p>
      <div className="contribute-grid">
        {LINKS.map(({ title, desc, href }) => (
          <a key={href} href={href} target="_blank" rel="noopener noreferrer" className="job-card">
            <span className="job-title">
              {title}
              <ArrowUpRight size={14} aria-hidden />
            </span>
            <span className="job-desc">{desc}</span>
          </a>
        ))}
      </div>
    </section>
  );
}

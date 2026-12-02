import Link from 'next/link';
import { homeFeaturesFor } from '../../../src/user-management/shared.js';
import { DocumentationLink } from '../documentation-link.js';
import { Icon } from '../nav-icon.js';
import { useNavEntries, useRequiredUserManagement } from './features.js';
import { InviteButton } from './invite.js';
import { QuickStart } from './quick-start.js';

/**
 * Home with user management on: the quick start first, from a fresh install
 * to a traced, costed request, then a directory of the gateway's areas.
 */
export function UserManagementHome() {
  const um = useRequiredUserManagement();
  const entries = useNavEntries();
  return (
    <div id="page-home" className="page home-overview">
      <div className="home-welcome">
        <h2>Welcome to Tokedex</h2>
      </div>
      <QuickStart />
      <HomeDirectory entries={entries} canInvite={um.can('invites.create')} />
    </div>
  );
}

/**
 * The gateway's areas, two to a row: each with its mark, its name, a line on
 * what it holds, and links to the pages this reader may open. One panel, as
 * Home's other sections are, with space between its entries and no rules.
 */
function HomeDirectory({ entries, canInvite }: { entries: Parameters<typeof homeFeaturesFor>[0]; canInvite: boolean }) {
  return (
    <section className="um-card home-features" aria-labelledby="home-features-title">
      <h3 id="home-features-title" className="home-features-title">Where things are</h3>
      <div className="home-directory">
        {homeFeaturesFor(entries, canInvite).map((feature) => (
          <article className="home-card home-row" key={feature.id} id={`home-feature-${feature.id}`} aria-labelledby={`home-feature-${feature.id}-title`}>
            <span className="home-card-icon">
              <Icon name={feature.icon} />
            </span>
            <h3 id={`home-feature-${feature.id}-title`}>
              <DocumentationLink slug={feature.docs.slug} anchor={feature.docs.anchor}>{feature.title}</DocumentationLink>
            </h3>
            <p>{feature.text}</p>
            <div className="home-card-links">
              {/* Each link is named apart from the sidebar's link to the same page, which has the bare label. */}
              {feature.links.map((link) => (
                <Link key={link.href} href={link.href} className="home-card-link" aria-label={`Open ${link.label}`}>
                  {link.label}
                </Link>
              ))}
              {feature.id === 'people' && canInvite && <InviteButton />}
            </div>
            <DocumentationLink slug={feature.docs.slug} anchor={feature.docs.anchor}>
              Guide<span className="docs-sr-only"> to {feature.title.toLowerCase()}</span>
            </DocumentationLink>
          </article>
        ))}
      </div>
    </section>
  );
}

import type { AppProps } from 'next/app';
import Head from 'next/head';
import { FOUNDATION_NAV, navEntryActive } from '../../src/user-management/shared.js';
import { SLACK_INSTALL_REDIRECT_PATH } from '../../src/alert-slack-install-codes.js';
import { DashboardShell } from '../components/shell.js';
import { PlaygroundSession } from '../components/playground.js';
import { keepNavigationsPastFailedPrefetches } from '../components/prefetched-navigation.js';
import '../styles.css';
import '../documentation.css';

keepNavigationsPastFailedPrefetches();

export default function App({ Component, pageProps, router }: AppProps) {
  // Guides are public static content, including help for a first sign-in.
  // No authentication or gateway request hooks mount on documentation routes,
  // nor on the page Slack sends the browser back to, which makes no request.
  if (router.pathname === '/docs' || router.pathname === '/docs/[slug]' || `${router.pathname}/` === SLACK_INSTALL_REDIRECT_PATH) {
    return <Component {...pageProps} />;
  }
  const pageTitle = FOUNDATION_NAV.find((entry) => navEntryActive(entry, router.pathname))?.label
    ?? (router.pathname === '/account' ? 'Account' : router.pathname === '/cli-sign-in' ? 'Sign in the CLI' : router.pathname === '/approve' ? 'Approve a change' : 'Page not found');
  return (
    <>
      <Head>
        <title>{`${pageTitle} · Tokedex | Artificial Analysis`}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </Head>
      <DashboardShell>
        <PlaygroundSession>
          <Component {...pageProps} />
        </PlaygroundSession>
      </DashboardShell>
    </>
  );
}

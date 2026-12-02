// `/alerts/slack/`: where Slack sends the browser back to, with a code and
// the round trip's state in the query, or an error. The page sends nothing
// and writes nothing on the server. It compares Slack's state with the round
// trip this tab started, notes what came back in this tab's entry (the code
// only when the state is this tab's), and sends the browser on to the Alerts
// page, which finishes with the signed-in session, carrying nothing Slack
// sent (`landFromSlack`, in `slack-install.tsx`). It never renders a value
// from the query, and leaves no code or state in the tab's history entry: it
// replaces the entry as it moves on, or rewrites its URL when it stays.
//
// It mounts without the shell (`pages/_app.tsx`), so no session or gateway
// request starts here: Slack's navigation back carries no session cookie,
// which is SameSite=Strict, while the page's own navigation on to Alerts,
// same-site, does. A tab that keeps no round trip still waiting for Slack
// (another tab, a crafted link, storage blocked or cleared, an entry too
// old) is told so and sent nowhere; on a Python or Rust gateway, which
// cannot start one, that is every visit.

import Head from 'next/head';
import { useRouter } from 'next/router';
import { useEffect, useRef, useState } from 'react';
import { SlackLandingPage, landFromSlack, type SlackLanding } from './slack-install.js';

export function SlackInstallLanding() {
  const router = useRouter();
  const [landing, setLanding] = useState<SlackLanding>({ kind: 'returning' });
  const landed = useRef(false);
  useEffect(() => {
    // Once Next has read the query into its router, which puts the query back
    // in this history entry as it does; the entry's state, which holds the
    // query too, goes with the rewrite.
    if (!router.isReady || landed.current) return;
    landed.current = true;
    setLanding(
      landFromSlack({
        storage: () => window.sessionStorage,
        search: window.location.search,
        now: Date.now(),
        replace: (path) => window.location.replace(path),
        rewrite: (path) => window.history.replaceState(null, '', path),
      }),
    );
  }, [router.isReady]);
  return (
    <>
      <Head>
        <title>Slack · Tokedex | Artificial Analysis</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </Head>
      <SlackLandingPage landing={landing} />
    </>
  );
}

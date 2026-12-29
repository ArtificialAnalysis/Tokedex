import { Head, Html, Main, NextScript } from 'next/document';

/**
 * Next's head, with the list of the build's pages before the scripts that
 * read it. Next puts it last, waits 3.8 seconds for it and then gives up on
 * the page's query for good: on a slow connection or a busy computer a link
 * to an open drawer or tab opened the page without it. Scripts run in order,
 * so here nothing waits for the list.
 */
class DashboardHead extends Head {
  override getScripts(files: Parameters<Head['getScripts']>[0]) {
    const isPageList = (script: { readonly key: string | null }) => script.key?.endsWith('/_buildManifest.js') === true;
    const scripts = super.getScripts(files);
    return [...scripts.filter(isPageList), ...scripts.filter((script) => !isPageList(script))];
  }
}

export default function Document() {
  return (
    <Html>
      <DashboardHead>
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any" />
      </DashboardHead>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}

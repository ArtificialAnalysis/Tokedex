export const DASHBOARD_BUILD_COMMAND =
  'cd typescript && pnpm install && pnpm build:gateway-dashboard';
export const DASHBOARD_BUNDLE_COMMAND =
  'cd typescript && pnpm install && pnpm --filter @tokedex/gateway bundle';

// The page the gateway serves when its dashboard export is missing or
// incomplete, with the commands that rebuild it.
export const FALLBACK_DASHBOARD_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Tokedex dashboard assets missing</title>
    <style>
      :root {
        color-scheme: light dark;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: #f8fafc;
        color: #111827;
      }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
      }
      main {
        width: min(720px, calc(100vw - 32px));
        border: 1px solid #d1d5db;
        border-radius: 8px;
        background: #ffffff;
        padding: 28px;
        box-shadow: 0 18px 48px rgba(15, 23, 42, 0.12);
      }
      h1 {
        margin: 0 0 12px;
        font-size: 24px;
        line-height: 1.2;
      }
      p {
        margin: 0 0 16px;
        line-height: 1.55;
        color: #4b5563;
      }
      code, pre {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 13px;
      }
      code.block, pre {
        display: block;
        overflow-x: auto;
        padding: 14px 16px;
        border-radius: 6px;
        background: #111827;
        color: #f9fafb;
        line-height: 1.5;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      ul {
        margin: 0 0 16px;
        padding-left: 22px;
        line-height: 1.7;
        color: #4b5563;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          background: #0f172a;
          color: #f9fafb;
        }
        main {
          background: #111827;
          border-color: #374151;
        }
        p, ul {
          color: #d1d5db;
        }
        code.block, pre {
          background: #030712;
        }
      }
    </style>
  </head>
  <body>
    <main>
      <h1>Gateway dashboard assets have not been built</h1>
      <p>
        This gateway is running, but the generated dashboard bundle is missing.
        Build the canonical TypeScript dashboard assets for the gateway you are
        running, then restart it.
      </p>
      <p>
        TypeScript gateway (<code>@tokedex/gateway</code>): rebuild the
        bundle, which copies the assets into its <code>dist/assets/</code>.
      </p>
      <code class="block">${DASHBOARD_BUNDLE_COMMAND}</code>
      <p>
        Python or Rust gateway: build the assets and sync them into the
        language package <code>assets/generated/</code> directory.
      </p>
      <code class="block">${DASHBOARD_BUILD_COMMAND}</code>
      <p>Either path produces a complete static export:</p>
      <ul>
        <li><code>index.html</code> and each page’s directory index</li>
        <li><code>_next/</code> JavaScript and stylesheet assets</li>
        <li><code>manifest.json</code> listing all export members</li>
      </ul>
    </main>
  </body>
</html>
`;

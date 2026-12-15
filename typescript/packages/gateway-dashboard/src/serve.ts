// Standalone-only, exact-path static delivery. Unknown paths fall through to
// the gateway; there is deliberately no SPA fallback or filesystem request I/O.
import { Hono } from "hono";

export interface DashboardAssets {
  readonly html: string;
  readonly files?: Readonly<Record<string, Uint8Array>>;
}

// Only this fixed, empty page may submit a form outside the gateway. There
// is no endpoint on the gateway that accepts or stores the reviewed text.
const optimaIntake = "https://artificialanalysis.ai/optima-tokedex";
const optimaPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Opening Optima · Tokedex | Artificial Analysis</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<script defer src="/optima-transfer.js"></script></head>
<body><p>Opening Optima… If this page stays open, return to the gateway and try again.</p>
<form method="post" action="${optimaIntake}"></form></body></html>`;

/**
 * How a gateway serves the dashboard beyond the bytes. Without options every
 * response carries its content type and nothing else.
 */
export interface DashboardServeOptions {
  /** Added to every dashboard response: a gateway's CSP and hardening headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Answers a request itself (a refusal) before any page is served; undefined serves it. */
  readonly admit?: (request: Request) => Response | undefined;
}

export function dashboardContentType(path: string): string {
  const extension = path.slice(path.lastIndexOf("."));
  return (
    (
      {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".txt": "text/plain; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".webp": "image/webp",
        ".ico": "image/x-icon",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
      } as Record<string, string>
    )[extension] ?? "application/octet-stream"
  );
}

export function createDashboardApp(
  assets: DashboardAssets,
  options: DashboardServeOptions = {},
): Hono {
  const app = new Hono();
  const extra = Object.entries(options.headers ?? {});
  if (assets.files?.["optima-transfer.js"]) {
    app.get("/optima-transfer", (c) => {
      const refusal = options.admit?.(c.req.raw);
      const headers = new Headers(options.headers);
      if (refusal) {
        for (const [name, value] of extra) refusal.headers.set(name, value);
        return refusal;
      }
      headers.set("Content-Type", dashboardContentType("index.html"));
      headers.set("Cache-Control", "no-store");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Content-Security-Policy",
        `default-src 'none'; script-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action ${optimaIntake}`);
      return new Response(optimaPage, { headers });
    });
  }
  const serve =
    (respond: () => Response) =>
    (c: { req: { raw: Request } }): Response => {
      const response = options.admit?.(c.req.raw) ?? respond();
      for (const [name, value] of extra) response.headers.set(name, value);
      return response;
    };
  app.get(
    "/",
    serve(
      () =>
        new Response(assets.html, {
          status: 200,
          headers: { "Content-Type": dashboardContentType("index.html") },
        }),
    ),
  );
  for (const [file, bytes] of Object.entries(assets.files ?? {})) {
    const handler = serve(
      () =>
        new Response(new Uint8Array(bytes).buffer, {
          headers: { "Content-Type": dashboardContentType(file) },
        }),
    );
    app.get("/" + file, handler);
    const encodedFile = file.replace(/\[/g, "%5B").replace(/\]/g, "%5D");
    if (encodedFile !== file) app.get("/" + encodedFile, handler);
    if (file.endsWith("/index.html")) {
      const route = "/" + file.slice(0, -"index.html".length);
      app.get(route, handler);
      app.get(route.slice(0, -1), handler);
    }
  }
  return app;
}

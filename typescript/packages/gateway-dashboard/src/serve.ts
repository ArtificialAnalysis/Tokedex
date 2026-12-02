// Standalone-only, exact-path static delivery. Unknown paths fall through to
// the gateway; there is deliberately no SPA fallback or filesystem request I/O.
import { Hono } from "hono";

export interface DashboardAssets {
  readonly html: string;
  readonly files?: Readonly<Record<string, Uint8Array>>;
}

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

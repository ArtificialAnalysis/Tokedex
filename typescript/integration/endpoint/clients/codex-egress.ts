import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { LOCAL_BYPASS } from "./process.ts";

/**
 * Codex's own switches for the traffic it starts by itself. Measured on
 * 0.152.0 behind a refusing proxy:
 * - `plugins` covers the featured-plugin fetch (chatgpt.com) and the curated
 *   plugin sync (github.com);
 * - analytics and the metrics exporter each cover the metrics upload
 *   (ab.chatgpt.com);
 * - the update check covers the release lookup (api.github.com).
 * With all four, a run reaches only its provider.
 */
export const CODEX_NONINTERACTIVE_ARGS: readonly string[] = Object.freeze([
  "-c",
  "analytics.enabled=false",
  "-c",
  'otel.metrics_exporter="none"',
  "-c",
  "check_for_update_on_startup=false",
]);

// Historical endpoint recordings also suppress plugin sync. Ordinary coding
// proofs preserve the plugin inventory and guard network access separately.
const CODEX_QUIET_ARGS: readonly string[] = Object.freeze([
  "--disable",
  "plugins",
  ...CODEX_NONINTERACTIVE_ARGS,
]);

const LOOPBACK_HOSTS = new Set(LOCAL_BYPASS.split(","));

/**
 * A proxy on loopback that a client's outbound traffic goes through. It
 * refuses and records every connection outside loopback and the target, so
 * traffic Codex starts that no switch covers never leaves the machine, and
 * the cell reports it.
 */
async function startEgressGuard(targetBaseUrl: string) {
  const attempts: string[] = [];
  const server = createServer((request, response) => {
    attempts.push(String(request.url));
    response.writeHead(403).end();
  });
  server.on("connect", (request, socket) => {
    attempts.push(String(request.url));
    // A client may reset the refused tunnel before reading the refusal.
    socket.on("error", () => {});
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const proxy = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const targetHost = new URL(targetBaseUrl).hostname.replace(/^\[|\]$/gu, "");
  const bypass = LOOPBACK_HOSTS.has(targetHost)
    ? LOCAL_BYPASS
    : `${LOCAL_BYPASS},${targetHost}`;
  return Object.freeze({
    environment: Object.freeze({
      ALL_PROXY: proxy,
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      NO_PROXY: bypass,
      all_proxy: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      no_proxy: bypass,
    }),
    attempts: (): readonly string[] => [...attempts],
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}

/** The failure a client's refused outbound attempts amount to, if any. */
function egressFailure(client: string, attempts: readonly string[]) {
  return attempts.length === 0
    ? undefined
    : `${client} tried to reach ${[...new Set(attempts)].sort().join(", ")} outside loopback and its target`;
}

export { CODEX_QUIET_ARGS, egressFailure, startEgressGuard };

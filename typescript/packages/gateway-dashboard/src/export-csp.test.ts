// exported-html-csp-clean. With user management on, the gateway serves the
// dashboard under `script-src 'self'; style-src 'self'` with no
// 'unsafe-inline', so an inline style or script anywhere in the export is a
// broken page, not a warning. This scans what ships, every HTML file of the
// export under dist/assets, and the component sources that render into it.
// The fallback page, shown when the export is missing, is shared with the
// Python and Rust gateways and keeps its one inline <style>; the gateway
// allows exactly that element by its hash while it serves the page.
//
// Next's pages-router static export emits no executable inline script: its
// only inline <script> is the `__NEXT_DATA__` JSON data block, which a
// browser never executes and CSP does not govern. So the policy needs no
// hashes or nonces, and this test is what notices if Next ever starts
// emitting one: then the policy would have to carry the build's sha256
// hashes, not 'unsafe-inline'.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";

import { FALLBACK_DASHBOARD_HTML } from "./fallback.js";

const assetDirectory = new URL("../dist/assets/", import.meta.url).pathname;
const frontendDirectory = new URL("../frontend/", import.meta.url).pathname;

function files(directory: string, suffix: string, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) {
      // Next's build output and dependencies are not sources.
      if (entry.name === "out" || entry.name === ".next" || entry.name === "node_modules") return [];
      return files(join(directory, entry.name), suffix, `${relative}/`);
    }
    return relative.endsWith(suffix) ? [relative] : [];
  });
}

/** Everything in one HTML document a strict CSP would refuse. */
function cspViolations(html: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/<[a-z][^>]*\sstyle\s*=/gi)) found.push(`style attribute: ${match[0].slice(0, 80)}`);
  for (const match of html.matchAll(/<style[\s>]/gi)) found.push(`<style> element at ${match.index}`);
  for (const match of html.matchAll(/<[a-z][^>]*\son[a-z]+\s*=/gi)) found.push(`inline event handler: ${match[0].slice(0, 80)}`);
  for (const match of html.matchAll(/\b(?:href|src|action)\s*=\s*["']?\s*javascript:/gi)) found.push(`javascript: URL at ${match.index}`);
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1] ?? "";
    const body = match[2] ?? "";
    if (/\ssrc\s*=/i.test(attributes)) {
      if (body.trim() !== "") found.push("a <script src> with an inline body");
      continue;
    }
    // A JSON data block is never executed, so CSP does not apply to it.
    if (/\stype\s*=\s*["']application\/json["']/i.test(attributes)) continue;
    found.push(`inline <script${attributes}>`);
  }
  return found;
}

describe("exported-html-csp-clean", () => {
  it("finds every kind of inline style and script it is looking for", () => {
    const dirty = [
      '<div style="color:red">',
      "<style>body{}</style>",
      "<script>alert(1)</script>",
      '<script type="module">import "x"</script>',
      '<button onclick="go()">',
      '<a href="javascript:go()">',
      '<script src="/a.js">inline()</script>',
    ];
    for (const html of dirty) assert.notDeepEqual(cspViolations(html), [], html);
    assert.deepEqual(
      cspViolations(
        '<link rel="stylesheet" href="/a.css"/><script src="/a.js" defer=""></script><script id="__NEXT_DATA__" type="application/json">{"style":"x"}</script>',
      ),
      [],
    );
  });

  it("ships HTML with no inline style, style element, inline script or handler", () => {
    const html = files(assetDirectory, ".html").filter((file) => file !== "fallback.html");
    assert.ok(html.includes("index.html") && html.includes("404.html"), `sanity: the export was scanned (${html.join(", ")})`);
    const violations = html.flatMap((file) => cspViolations(readFileSync(join(assetDirectory, file), "utf8")).map((problem) => `${file}: ${problem}`));
    assert.deepEqual(violations, []);
  });

  it("ships a fallback page whose only inline content is one <style> element", () => {
    assert.deepEqual(cspViolations(FALLBACK_DASHBOARD_HTML).map((problem) => problem.replace(/ at \d+$/, "")), ["<style> element"]);
    assert.equal(readFileSync(join(assetDirectory, "fallback.html"), "utf8"), FALLBACK_DASHBOARD_HTML);
  });

  it("renders no style prop or raw HTML from the dashboard sources", () => {
    // A style prop reaches the markup whenever a component prerenders, and
    // raw HTML can carry anything; geometry is set through the CSSOM instead.
    const sources = files(frontendDirectory, ".tsx");
    assert.ok(sources.length > 10, `sanity: the sources were scanned (${sources.length})`);
    const offending = sources.flatMap((file) => {
      const text = readFileSync(join(frontendDirectory, file), "utf8");
      return [/\sstyle=\{/, /dangerouslySetInnerHTML/].filter((pattern) => pattern.test(text)).map((pattern) => `${file}: ${pattern.source}`);
    });
    assert.deepEqual(offending, []);
  });
});

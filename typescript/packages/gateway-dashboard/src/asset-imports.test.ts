import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";

import { loadDashboardAssets } from "./runtime.js";
import { createDashboardApp } from "./serve.js";

const assetDirectory = new URL("../dist/assets/", import.meta.url);
const manifest = JSON.parse(
  readFileSync(new URL("manifest.json", assetDirectory), "utf8"),
) as string[];

describe("generated dashboard export", () => {
  it("manifest covers the complete static tree", () => {
    const onDisk = listFiles(assetDirectory.pathname).filter(
      (file) => file !== "fallback.html" && file !== "manifest.json",
    );
    assert.deepEqual(manifest, onDisk);
    assert.equal(
      new Set(manifest).size,
      manifest.length,
      "manifest contains duplicate paths",
    );
  });

  it("serves every generated member byte-for-byte", async () => {
    const app = createDashboardApp(loadDashboardAssets());
    for (const file of manifest) {
      const response = await app.request(`/${file}`);
      assert.equal(response.status, 200, file);
      assert.deepEqual(
        new Uint8Array(await response.arrayBuffer()),
        Uint8Array.from(readFileSync(new URL(file, assetDirectory))),
        file,
      );
    }
  });

  it("brands every exported page with a local browser icon", async () => {
    const app = createDashboardApp(loadDashboardAssets());
    const response = await app.request("/favicon.svg");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/svg+xml");
    assert.match(await response.text(), /<svg\b[^>]*viewBox="0 0 32 32"/);
    for (const file of manifest.filter((file) => file.endsWith(".html"))) {
      const html = readFileSync(new URL(file, assetDirectory), "utf8");
      const icons = [...html.matchAll(/<link\b[^>]*>/g)]
        .map(([tag]) => tag)
        .filter((tag) => /\brel="icon"/.test(tag));
      assert.equal(icons.length, 1, file);
      assert.match(icons[0]!, /\bhref="\/favicon\.svg"/, file);
      assert.match(icons[0]!, /\btype="image\/svg\+xml"/, file);
    }
  });

  it("gives every exported page its own branded browser title", () => {
    const pageLabels: Record<string, string> = {
      "/": "Home",
      "/account": "Account",
      "/alerts": "Alerts",
      "/alerts/slack": "Slack",
      "/api-keys": "API keys",
      "/approve": "Approve a change",
      "/cli-sign-in": "Sign in the CLI",
      "/events": "Audit log",
      "/members": "Members",
      "/models": "Models & Routing",
      "/observability": "Observability",
      "/playground": "Playground",
      "/pricing": "Pricing",
      "/providers": "Providers",
      "/settings": "Settings",
      "/spend": "Spend & budgets",
      "/usage": "Usage",
      "/vkeys": "Virtual keys",
      "/workspaces": "Workspaces",
      "/404": "Page not found",
    };
    for (const file of manifest.filter((file) => file.endsWith(".html"))) {
      const html = readFileSync(new URL(file, assetDirectory), "utf8");
      const data = JSON.parse(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)![1]!) as {
        page: string;
        props: { pageProps: { article?: { title: string } } };
      };
      const label = data.page.startsWith("/docs")
        ? data.props.pageProps.article?.title ?? "Documentation"
        : pageLabels[data.page];
      assert.ok(label, `${file} has an independently expected page label`);
      const actual = /<title\b[^>]*>(.*?)<\/title>/.exec(html)?.[1];
      const expected = `${label} · Tokedex | Artificial Analysis`.replaceAll("&", "&amp;");
      assert.equal(actual, expected, file);
    }
  });

  it("serves every local script, stylesheet, and image referenced by exported HTML", async () => {
    const app = createDashboardApp(loadDashboardAssets());
    const missing: string[] = [];
    for (const file of manifest.filter((file) => file.endsWith(".html"))) {
      const html = readFileSync(new URL(file, assetDirectory), "utf8");
      for (const match of html.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) {
        const reference = match[1];
        if (!reference || /^(?:[a-z]+:|#|\/\/)/i.test(reference)) continue;
        const path = new URL(reference, `http://dashboard.test/${file}`)
          .pathname;
        const response = await app.request(path);
        if (response.status !== 200)
          missing.push(`${file}: ${reference} -> ${response.status}`);
      }
    }
    assert.deepEqual(
      missing,
      [],
      `unserved HTML dependencies:\n${missing.join("\n")}`,
    );
  });
});

function listFiles(directory: string, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const relative = prefix + entry.name;
      return entry.isDirectory()
        ? listFiles(join(directory, entry.name), `${relative}/`)
        : [relative];
    })
    .sort();
}

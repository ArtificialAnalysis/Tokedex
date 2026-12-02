import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  createDashboardApp,
  type DashboardAssets,
} from "./serve.js";

const directoryRoutes = [
  "",
  "providers",
  "keys",
  "vkeys",
  "playground",
  "observability",
  "usage",
  "events",
];
const encoder = new TextEncoder();
const files: Record<string, Uint8Array> = Object.fromEntries(
  directoryRoutes.map((route) => {
    const file = route ? `${route}/index.html` : "index.html";
    return [
      file,
      encoder.encode(`<html data-route="${route || "root"}"></html>`),
    ] as const;
  }),
);
Object.assign(files, {
  "_next/static/app.js": encoder.encode('console.log("dashboard")'),
  "_next/static/chunks/pages/docs/[slug]-a1b2.js": encoder.encode('console.log("dynamic docs")'),
  "_next/static/app.css": encoder.encode("body { color: navy }"),
  "data/config.json": encoder.encode('{"enabled":true}'),
  "images/mark.svg": encoder.encode("<svg></svg>"),
  "images/pixel.png": Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 0xff),
  "fonts/dashboard.woff2": Uint8Array.of(0x77, 0x4f, 0x46, 0x32, 0, 0xfe),
});

const assets: DashboardAssets = {
  html: new TextDecoder().decode(files["index.html"]),
  files,
};

describe("createDashboardApp", () => {
  const app = createDashboardApp(assets);



  it("serves only a Buffer subarray, not its pooled backing storage", async () => {
    const backing = Buffer.from("private-prefix|PUBLIC|private-suffix");
    const selected = backing.subarray(15, 21);
    const response = await createDashboardApp({
      html: "<html></html>",
      files: { "slice.bin": selected },
    }).request("/slice.bin");

    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "application/octet-stream",
    );
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      encoder.encode("PUBLIC"),
    );
  });

  it("serves literal and encoded brackets in a dynamic Next page asset", async () => {
    const file = "_next/static/chunks/pages/docs/[slug]-a1b2.js";
    for (const path of [
      `/${file}`,
      "/_next/static/chunks/pages/docs/%5Bslug%5D-a1b2.js",
      "/_next/static/chunks/pages/docs/%5bslug%5d-a1b2.js",
      "/_next/static/chunks/pages/docs/%5Bslug%5d-a1b2.js",
    ]) {
      const response = await app.request(path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), files[file], path);
    }
    for (const path of [
      "/_next/static/chunks/pages/docs/%255Bslug%255D-a1b2.js",
      "/_next/static/chunks/pages/docs/%2e%2e/secret.js",
      "/_next/static/chunks/pages/docs/[slug]/../secret.js",
      "/_next/static/chunks/pages/docs/%5Bslug%5D-a1b2.js/missing",
    ]) assert.equal((await app.request(path)).status, 404, path);
  });

  it("falls through unknown dashboard and API paths", async () => {
    for (const path of [
      "/unknown",
      "/models/missing.js",
      "/v1/models",
      "/control/status",
    ]) {
      assert.equal((await app.request(path)).status, 404, path);
    }
  });
});

describe("fallback dashboard", () => {
  const app = createDashboardApp({
    html: "<!doctype html><p>assets unavailable</p>",
  });

  it("is available at the root only", async () => {
    const root = await app.request("/");
    assert.equal(root.status, 200);
    assert.equal(await root.text(), "<!doctype html><p>assets unavailable</p>");
    for (const path of [
      "/models",
      "/models/",
      "/index.html",
      "/app.js",
      "/fallback.css",
      "/v1/models",
    ]) {
      assert.equal((await app.request(path)).status, 404, path);
    }
  });
});

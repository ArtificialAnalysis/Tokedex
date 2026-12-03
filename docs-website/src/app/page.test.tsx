import assert from "node:assert/strict";
import { renderToReadableStream } from "react-dom/server";
import { test } from "vitest";
import Home from "./page";
import { getDoc } from "@/lib/content";
import { buildSearchIndex } from "@/lib/search-index.mjs";

test("homepage search sections point to anchors on the rendered homepage", async () => {
  const doc = await getDoc("/");
  assert.ok(doc);
  const index = buildSearchIndex([{ href: "/", title: "Tokedex", body: doc.body }]);
  const html = await new Response(await renderToReadableStream(<Home />)).text();
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  const sections = index.sections.filter(({ heading }) => heading !== null);

  assert.ok(sections.length > 0);
  for (const { heading, id } of sections) {
    assert.ok(id, `${heading} is missing a search anchor`);
    assert.equal(ids.filter((candidate) => candidate === id).length, 1, `/#${id} must identify one element`);
  }
});

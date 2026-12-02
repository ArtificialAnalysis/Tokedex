import assert from "node:assert/strict";
import { test } from "vitest";
import { buildSearchIndex, codeWords, proseLineToText } from "./search-index.mjs";
import { highlight, searchDocs, snippet, stemOf } from "./search.mjs";



test("proseLineToText drops block and inline markup but keeps code text", () => {
  assert.equal(proseLineToText("- Set **`max_steps`** in [the config](/x) to _two_."), "Set max_steps in the config to two.");
  assert.equal(proseLineToText("> **Tip:** Rotate first."), "Tip: Rotate first.");
  assert.equal(proseLineToText("| `a\\|b` | Yes |"), "a|b Yes");
  assert.equal(proseLineToText("|---|:--:|"), "");
  assert.equal(proseLineToText("keep snake_case_words intact"), "keep snake_case_words intact");
});

test("codeWords keeps identifiers, flags and their parts, not keywords or numbers", () => {
  const words = codeWords("const widget = await client.widgets.create({ flavour: 'plain' }) // --dry-run 2026");
  for (const word of ["widget", "client.widgets.create", "widgets", "create", "flavour", "plain", "--dry-run"]) assert.ok(words.has(word), word);
  for (const word of ["const", "await", "2026"]) assert.ok(!words.has(word), word);
});




test("buildSearchIndex keeps pages in the order given", () => {
  const index = buildSearchIndex([
    { href: "/b", title: "B", body: "Bee text." },
    { href: "/a", title: "A", body: "Ay text.\n\n## More\n\nMore text." },
  ]);
  assert.equal(index.version, 1);
  assert.deepEqual(index.pages, [
    { href: "/b", title: "B" },
    { href: "/a", title: "A" },
  ]);
  assert.deepEqual(
    index.sections.map(({ page, heading }) => [page, heading]),
    [
      [0, null],
      [1, null],
      [1, "More"],
    ],
  );
});

const INDEX = buildSearchIndex([
  { href: "/sprockets", title: "Sprockets", body: "Sprockets mesh with gears.\n\n## Oil a sprocket\n\nUse light oil.\n" },
  {
    href: "/gears",
    title: "Gears",
    body: [
      "Gears are round.",
      "## Gear ratios",
      "A sprocket and a gear set the ratio.",
      "## Teeth",
      "Count the teeth on the sprocket.",
      "## Wear",
      "A worn sprocket slips.",
      "## Noise",
      "A dry sprocket squeaks.",
      "## Setup",
      "```sh\ngearctl calibrate --torque\n```",
    ].join("\n\n"),
  },
]);

test("searchDocs needs every word, ranks a title above text, and links each section's anchor", () => {
  const results = searchDocs(INDEX, "sprocket");
  assert.equal(results[0].href, "/sprockets");
  assert.equal(results[1].href, "/sprockets#oil-a-sprocket");
  assert.deepEqual(searchDocs(INDEX, "sprocket squeaks").map((r) => r.href), ["/gears#noise"]);
  assert.deepEqual(searchDocs(INDEX, "sprocket unicorn"), []);
  assert.deepEqual(searchDocs(INDEX, "   "), []);
});


test("searchDocs finds words in code and inflected words by their stem", () => {
  assert.deepEqual(searchDocs(INDEX, "calibrate").map((r) => r.href), ["/gears#setup"]);
  assert.equal(searchDocs(INDEX, "gearing")[0].href, "/gears");
  assert.equal(stemOf("streaming"), "stream");
  assert.equal(stemOf("keys"), null);
});


test("snippet centres on the match and marks it", () => {
  const text = `${"lead ".repeat(30)}the needle sits here ${"tail ".repeat(60)}`;
  const parts = snippet(text, ["needle"]);
  const joined = parts.map((p) => p.text).join("");
  assert.ok(joined.startsWith("…") && joined.endsWith("…"));
  assert.ok(joined.length <= 170);
  assert.deepEqual(parts.filter((p) => p.hit).map((p) => p.text), ["needle"]);
  assert.deepEqual(highlight("Key keys", ["key"]), [
    { text: "Key", hit: true },
    { text: " ", hit: false },
    { text: "key", hit: true },
    { text: "s", hit: false },
  ]);
});

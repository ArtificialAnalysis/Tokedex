import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import {
  lineAtoms,
  pageViews,
  parsePageSwitches,
  parseWhenOpener,
  scanViews,
  splitInlineVariants,
  tokenizeSwitchForms,
  viewSwitchCss,
  viewsToRawMarkdown,
} from "./views.mjs";
import { effectiveChoice, parseChoice } from "./view-store.ts";

const PAGE_APIS = ["chat", "messages"];
/** The conditions of an opener that uses none of the switches besides lang and api. */
const NO_SWITCHES = { client: [], interface: [], platform: [] };

test("a :::when opener takes lang= and api= conditions in any order", () => {
  assert.deepEqual(parseWhenOpener(":::when lang=py"), { lang: ["py"], api: [], ...NO_SWITCHES });
  assert.deepEqual(parseWhenOpener(":::when api=chat,messages lang=ts,py", { apis: PAGE_APIS }), {
    lang: ["ts", "py"],
    api: ["chat", "messages"],
    ...NO_SWITCHES,
  });
  assert.equal(parseWhenOpener(":::note"), null);
  assert.equal(parseWhenOpener(":::whenever lang=py"), null);
});


test("an unclosed or nested block fails", () => {
  assert.throws(() => scanViews(":::when lang=py\n\nBody.\n"), /opened at line 1 is never closed/);
  assert.throws(
    () => scanViews(":::when lang=py\n\n:::when lang=ts\n\n:::\n\n:::\n"),
    /line 3: ":::when" opened inside the ":::when" block from line 1; blocks do not nest/,
  );
});

test("a stray closer or another container fails", () => {
  assert.throws(() => scanViews("Text.\n\n:::\n"), /line 3: a ":::" closer with no open block/);
  assert.throws(() => scanViews(":::when lang=py\n\n:::\n\n:::\n"), /line 5: a ":::" closer with no open block/);
  assert.throws(() => scanViews("Intro.\n\n:::note\n\nBody.\n\n:::\n"), /line 3: ":::note" is not a block the site renders/);
  assert.equal(scanViews("```mermaid\nA:::person\n:::\n```\n").blocks, 0);
});

test("markers inside code fences and inline code are text", () => {
  const md = "Write `:::when lang=py` and `[[a|b]]`.\n\n```md\n:::when lang=go\n[[a|b|c|d]]\n```\n";
  const summary = scanViews(md);
  assert.deepEqual([summary.blocks, summary.langBlocks, summary.apiBlocks, summary.variants, summary.apiNames, summary.apiVariants], [0, 0, 0, 0, 0, 0]);
  assert.ok(Object.values(summary).every((n) => n === 0));
  assert.equal(viewsToRawMarkdown(md), md);
});

test("inline variants list TypeScript, Python, Rust; two names give Python's to Rust", () => {
  assert.deepEqual(splitInlineVariants("Set [[maxSteps|max_steps]] now"), [
    "Set ",
    { ts: "maxSteps", py: "max_steps", rust: "max_steps", source: "[[maxSteps|max_steps]]" },
    " now",
  ]);
  const [three] = splitInlineVariants("[[a|b|c]]");
  assert.deepEqual(three, { ts: "a", py: "b", rust: "c", source: "[[a|b|c]]" });
  assert.deepEqual(splitInlineVariants("Callable[[T], Any] and [[only]]"), ["Callable[[T], Any] and [[only]]"]);
  assert.throws(() => splitInlineVariants("[[a|b|c|d]]"), /has 4 names/);
  assert.throws(() => splitInlineVariants("[[a||c]]"), /empty name/);
});


test("the language switch shows for language blocks, variants or apis; the API switch only for apis", () => {
  const none = { client: false, interface: false, platform: false };
  assert.deepEqual(pageViews("Plain page.\n"), { lang: false, api: false, ...none });
  assert.deepEqual(pageViews("Use [[a|b]].\n"), { lang: true, api: false, ...none });
  assert.deepEqual(pageViews(":::when lang=rust\n\nRust.\n\n:::\n"), { lang: true, api: false, ...none });
  assert.deepEqual(pageViews(":::when api=chat\n\nChat.\n\n:::\n", { apis: PAGE_APIS }), { lang: false, api: true, ...none });
  assert.deepEqual(pageViews(`:::when api=chat\n\n${"```ts tab=s\nx\n```\n\n```python tab=s\ny\n```"}\n\n:::\n`, { apis: PAGE_APIS }), { lang: true, api: true, ...none });
});

test("frontmatter apis is an ordered list of known ids", () => {
  const parsePageApis = (apis: unknown) => parsePageSwitches({ apis }).apis;
  assert.deepEqual(parsePageApis(undefined), []);
  assert.deepEqual(parsePageApis(["messages", "chat"]), ["messages", "chat"]);
  assert.throws(() => parsePageApis("chat"), /must be a non-empty list/);
  assert.throws(() => parsePageApis([]), /must be a non-empty list/);
  assert.throws(() => parsePageApis(["chat", "batch"]), /unknown API "batch"/);
  assert.throws(() => parsePageApis(["chat", "chat"]), /lists "chat" twice/);
});

test("a page shows the stored API when it offers it, otherwise its first, and keeps the preference", () => {
  assert.equal(effectiveChoice("messages", PAGE_APIS), "messages");
  assert.equal(effectiveChoice("gemini", PAGE_APIS), "chat");
  assert.equal(effectiveChoice(null, PAGE_APIS), "chat");
  assert.equal(effectiveChoice("chat", []), undefined);
  assert.equal(parseChoice("api", "responses"), "responses");
  assert.equal(parseChoice("api", "garbage"), null);
});



type Node = { type: string; value?: string; children?: Node[]; data?: Record<string, unknown>; depth?: number };




test("[[api …]] and [[api-name]] fail unless every page API has exactly one value", () => {
  const fails = (md: string, pattern: RegExp, apis = PAGE_APIS) => assert.throws(() => scanViews(md, { apis }), pattern);
  fails("[[api chat=`a`]]", /line 1: "\[\[api chat=`a`\]\]" has no value for messages/);
  fails("[[api chat=`a` | messages=`b` | gemini=`c`]]", /api "gemini" is not in the page's apis list \(chat, messages\)/);
  fails("[[api chat=`a` | chat=`b` | messages=`c`]]", /gives chat= twice/);
  fails("[[api chat=`a` | batch=`b`]]", /unknown api "batch"/);
  fails("[[api chat=`a` | messages=]]", /messages= has no value/);
  fails("[[api chat=the `a` | messages=b]]", /plain text or as one code span, not both/);
  fails("[[api `a` | messages=b]]", /is not a value/);
  fails("[[api chat=`a` | messages=`b`", /is never closed/);
  fails("[[api chat=a | messages=b]]", /needs an "apis" list/, []);
  fails("Use [[api-name]].", /needs an "apis" list/, []);
  assert.equal(scanViews("Write `[[api-name]]` and `[[api chat=x]]` literally.", { apis: [] }).apiNames, 0);
});





/* ---- client, interface and platform switches ---- */

const CLIENTS = ["openai", "anthropic", "curl", "tokedex"];
const GW = { clients: CLIENTS, interfaces: ["dashboard", "http"], platforms: ["docker", "npm"] };

test("frontmatter clients, interfaces and platforms are ordered lists of known ids", () => {
  assert.deepEqual(parsePageSwitches({ title: "T" }), { apis: [], clients: [], interfaces: [], platforms: [] });
  assert.deepEqual(parsePageSwitches({ clients: ["curl", "openai"], interfaces: ["http", "dashboard"], platforms: ["npm"] }), {
    apis: [],
    clients: ["curl", "openai"],
    interfaces: ["http", "dashboard"],
    platforms: ["npm"],
  });
  assert.throws(() => parsePageSwitches({ clients: ["openai", "python"] }), /frontmatter "clients" lists unknown client "python"; known ids: openai, anthropic, curl, tokedex/);
  assert.throws(() => parsePageSwitches({ interfaces: ["cli"] }), /unknown interface "cli"; known ids: dashboard, http/);
  assert.throws(() => parsePageSwitches({ platforms: "docker" }), /"platforms" must be a non-empty list/);
  assert.throws(() => parsePageSwitches({ platforms: ["npm", "npm"] }), /"platforms" lists "npm" twice/);
});

test("a :::when opener combines client=, interface= and platform= with lang= and api=", () => {
  assert.deepEqual(parseWhenOpener(":::when client=openai,anthropic lang=rust", GW), {
    lang: ["rust"],
    api: [],
    client: ["openai", "anthropic"],
    interface: [],
    platform: [],
  });
  assert.deepEqual(parseWhenOpener(":::when platform=npm interface=http api=chat", { ...GW, apis: PAGE_APIS }), {
    lang: [],
    api: ["chat"],
    client: [],
    interface: ["http"],
    platform: ["npm"],
  });
  const fails = (line: string, pattern: RegExp, lists: object = GW) =>
    assert.throws(() => scanViews(`Intro.\n\n${line}\n\nBody.\n\n:::\n`, lists), pattern);
  fails(":::when client=python", /line 3: ":::when client=python": unknown client "python"; known ids: openai, anthropic, curl, tokedex/);
  fails(":::when platform=kubernetes", /platform "kubernetes" is not in the page's platforms list \(docker, npm\)/);
  fails(":::when interface=http", /uses interface= but the page has no "interfaces" list in its frontmatter/, {});
  fails(":::when client=curl client=openai", /gives client= twice/);
  fails(":::when os=linux", /"os=linux" is not a condition; write <key>=<ids> with a key from lang, api, client, interface, platform/);
});

test("[[<key>-name]] and [[<key> …]] work for every switch, with one value per listed id", () => {
  const segments = tokenizeSwitchForms(lineAtoms("Open [[interface-name]]: [[interface dashboard=the Budgets page | http=`GET /v1/budgets`]]."), GW);
  assert.deepEqual(
    segments.map((seg) => seg.type),
    ["text", "switchName", "text", "switchVariant", "text"],
  );
  const [, name, , variant] = segments;
  assert.equal(name.type === "switchName" && name.key, "interface");
  assert.deepEqual(
    variant.type === "switchVariant" && variant.values.map(({ id, value }) => [id, value.type, value.value]),
    [
      ["dashboard", "text", "the Budgets page"],
      ["http", "code", "GET /v1/budgets"],
    ],
  );
  const summary = scanViews("Use [[client-name]] with [[platform docker=`docker run` | npm=`npx tokedex`]] and [[a|b]].", GW);
  assert.deepEqual([summary.clientNames, summary.platformVariants, summary.variants, summary.apiNames], [1, 1, 1, 0]);
  const fails = (md: string, pattern: RegExp, lists: object = GW) => assert.throws(() => scanViews(md, lists), pattern);
  fails("[[client openai=a | anthropic=b | curl=c]]", /has no value for tokedex; give one for every client in the page's clients \(openai, anthropic, curl, tokedex\)/);
  fails("[[platform docker=a | npm=b | kubernetes=c]]", /platform "kubernetes" is not in the page's platforms list \(docker, npm\)/);
  fails("Use [[client-name]].", /"\[\[client-name\]\]" needs a "clients" list/, {});
  fails("[[interface dashboard=a | http=b]]", /needs an "interfaces" list/, {});
  fails("| F |\n|---|\n| [[interface dashboard=a | http=b]] |\n", /line 3: in a table, write the separators/);
  assert.equal(scanViews("| F |\n|---|\n| [[interface dashboard=a \\| http=`b`]] |\n", GW).interfaceVariants, 1);
  assert.equal(scanViews("Write `[[client-name]]` literally.", {}).clientNames, 0);
});

const tabGroup = (...langs: string[]) => langs.map((lang) => `\`\`\`${lang} tab=sample\ncode\n\`\`\``).join("\n\n");

test("the language switch shows only on pages with language-dependent content (rule 7)", () => {
  const views = (md: string, lists: object) => pageViews(md, lists);
  // interfaces or platforms with bash samples: no language switch
  assert.deepEqual(views(`:::when interface=http\n\n${tabGroup("bash", "json")}\n\n:::\n`, { interfaces: ["dashboard", "http"] }), {
    lang: false,
    api: false,
    client: false,
    interface: true,
    platform: false,
  });
  assert.equal(views("```bash\nnpx tokedex\n```\n", { platforms: ["docker", "npm"] }).lang, false);
  // a tab group in more than one language, on a page with a switch
  assert.equal(views(`:::when client=tokedex\n\n${tabGroup("ts", "python")}\n\n:::\n`, { clients: CLIENTS }).lang, true);
  assert.equal(views(`${tabGroup("typescript", "rs")}\n`, { platforms: ["docker"] }).lang, true);
  // one language, or fences that are not one group, do not count
  assert.equal(views(`${tabGroup("ts", "bash")}\n`, { clients: CLIENTS }).lang, false);
  assert.equal(views("```ts tab=a\nx\n```\n\nBetween.\n\n```py tab=a\ny\n```\n", { clients: CLIENTS }).lang, false);
  assert.equal(views("```ts tab=a\nx\n```\n```py tab=b\ny\n```\n", { clients: CLIENTS }).lang, false);
  // a language block or inline variant still counts
  assert.equal(views(":::when lang=py client=tokedex\n\nPy.\n\n:::\n", { clients: CLIENTS }).lang, true);
  // a page with tab groups and no view markup keeps its tabs and gets no bar
  assert.deepEqual(Object.values(views(`${tabGroup("ts", "py")}\n`, {})).some(Boolean), false);
});

test("a page shows the stored client, interface or platform when it offers it, otherwise its first", () => {
  assert.equal(effectiveChoice("curl", CLIENTS), "curl");
  assert.equal(effectiveChoice("kubernetes", ["docker", "npm"]), "docker");
  assert.equal(parseChoice("client", "tokedex"), "tokedex");
  assert.equal(parseChoice("platform", "kubernetes"), "kubernetes");
  assert.equal(parseChoice("interface", "chat"), null);
  assert.equal(parseChoice("unknown", "chat"), null);
});




test("the switch CSS in globals.css is generated from VIEW_SWITCHES and falls back to the page's first id", async () => {
  const { CSS_FILE, withViewCss } = await import("../../scripts/generate-view-css.mjs");
  const css = readFileSync(CSS_FILE, "utf8");
  assert.equal(withViewCss(css), css, "run node scripts/generate-view-css.mjs");
  const rules = viewSwitchCss();
  for (const key of ["api", "client", "interface", "platform"]) {
    assert.match(rules, new RegExp(`html:not\\(\\[data-${key}\\]\\) \\[data-${key}-first="[a-z]+"\\] \\.view-when\\[data-when-${key}\\]`));
  }
  // a stored client the page does not offer: the page's first client shows
  assert.ok(
    rules.includes(
      'html[data-client="tokedex"] [data-client-first="openai"]:not([data-clients~="tokedex"]) .view-when[data-when-client]:not([data-when-client~="openai"])',
    ),
  );
  assert.ok(rules.includes('html[data-platform="npm"] [data-platforms~="npm"] .view-option[data-view-platform="npm"]'));
});

test("a switch value holding bold, italic, a link or other inline Markdown is refused, with what to write instead", () => {
  const fix = /a value is plain text or one code span\. Write the words without the markup, or as `code`, or put text that needs formatting in a ":::when" block/;
  const fails = (md: string, pattern: RegExp, lists: object) => {
    assert.throws(() => scanViews(md, lists), pattern);
    assert.throws(() => scanViews(md, lists), fix);
    assert.throws(() => viewsToRawMarkdown(md, lists), fix);
  };
  const I = { interfaces: ["dashboard", "http"] };
  fails("Open [[interface dashboard=**Spend & budgets** | http=`GET /v1/budgets`]] now.", /line 1: .*dashboard='s value holds bold or italic \(\*\)/, I);
  fails("Open [[interface dashboard=_Spend_ | http=`x`]].", /dashboard='s value holds bold or italic \(_\)/, I);
  fails("| W |\n|---|\n| [[interface dashboard=*Spend* \\| http=`x`]] |\n", /line 3: .*dashboard='s value holds bold or italic \(\*\)/, I);
  fails("Read [[api chat=the **first** choice | messages=`content`]].", /chat='s value holds bold or italic/, { apis: PAGE_APIS });
  fails("| F |\n|---|\n| [[api chat=*x* \\| messages=`y`]] |\n", /line 3: .*chat='s value holds bold or italic/, { apis: PAGE_APIS });
  fails("[[interface dashboard=see [Budgets](/budgets) | http=x]]", /holds a link/, I);
  fails("[[interface dashboard=~~old~~ | http=x]]", /holds strikethrough/, I);
  fails("[[interface dashboard=<b>x</b> | http=x]]", /holds a link or HTML/, I);
  fails("[[interface dashboard=x | http=https://example.test]]", /http='s value holds a bare URL/, I);
  // what stays text: &, snake_case, a lone star, escaped markup, markup inside a code span
  assert.equal(scanViews("[[interface dashboard=Spend & budgets | http=max_tokens 5 * 3]]", I).interfaceVariants, 1);
  assert.equal(scanViews("[[interface dashboard=\\*not bold\\* | http=`**code**`]]", I).interfaceVariants, 1);
});

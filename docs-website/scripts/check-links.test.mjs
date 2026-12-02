import assert from "node:assert/strict";
import { test } from "vitest";
import { checkSite, headingIds, linkTargets, slugify } from "./check-links.mjs";

const page = (title, body) => `---\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;
const nav = (...items) => [{ items: items.map(([title, href]) => ({ title, href })) }];

test("headings get the ids the site gives them", () => {
  assert.equal(slugify("SDK facade — namespaced chat + Router"), "sdk-facade--namespaced-chat--router");
  const ids = headingIds("## Create a `key`\n\n## Create a key\n\n### Rate limit {#Provider.RateLimit}\n\n```md\n## Not a heading\n```\n");
  assert.deepEqual([...ids], ["create-a-key", "create-a-key-1", "Provider.RateLimit"]);
});




test("headings and links inside view blocks belong to the page; a variant heading is ided by its TypeScript name", () => {
  const body = ":::when lang=py\n\n## Use it async\n\nSee [keys](/keys#create-a-key).\n\n:::\n\n## Set [[maxSteps|max_steps]]\n";
  assert.deepEqual([...headingIds(body)], ["use-it-async", "set-maxsteps"]);
  assert.deepEqual(linkTargets(body), [{ target: "/keys#create-a-key", line: 5 }]);
  const pages = new Map([
    ["index.md", page("Home", "[async](/views#use-it-async) [steps](/views#set-maxsteps)")],
    ["keys.md", page("Keys", "## Create a key")],
    ["views.md", page("Views", body)],
  ]);
  assert.deepEqual(checkSite({ pages, nav: nav(["Overview", "/"], ["Keys", "/keys"], ["Views", "/views"]) }), []);
});

test("malformed view markup is reported", () => {
  const pages = new Map([["index.md", page("Home", ":::when lang=go\n\nGo.\n\n:::")]]);
  assert.deepEqual(checkSite({ pages, nav: nav(["Overview", "/"]) }), [
    'index.md: [views] line 7: ":::when lang=go": unknown lang "go"; known ids: ts, py, rust',
  ]);
});


test("client, interface and platform markup is checked, and their forms id headings by the page's first id", () => {
  const gwPage = (title, frontmatter, body) => `---\ntitle: ${title}\n${frontmatter}\n---\n\n# ${title}\n\n${body}\n`;
  assert.deepEqual([...headingIds("## Connect [[client-name]]\n", { clients: ["curl", "openai"] })], ["connect-curl"]);
  const pages = new Map([
    ["index.md", page("Home", "[curl](/connect#connect-curl) [budget](/budgets#set-a-budget-in-the-dashboard)")],
    ["connect.md", gwPage("Connect", "clients: [curl, openai]", "## Connect [[client-name]]\n\n:::when client=openai lang=py\n\nPython.\n\n:::")],
    ["budgets.md", gwPage("Budgets", "interfaces: [dashboard, http]", "## Set a budget in [[interface dashboard=the dashboard | http=the API]]")],
    ["broken.md", gwPage("Broken", "platforms: [docker, npm]", "Text.\n\n:::when platform=kubernetes\n\nK8s.\n\n:::")],
    ["unlisted.md", page("Unlisted", "[[client openai=a | curl=b]]")],
  ]);
  assert.deepEqual(
    checkSite({ pages, nav: nav(["Overview", "/"], ["Connect", "/connect"], ["Budgets", "/budgets"], ["Broken", "/broken"], ["Unlisted", "/unlisted"]) }),
    [
      'broken.md: [views] line 10: ":::when platform=kubernetes": platform "kubernetes" is not in the page\'s platforms list (docker, npm)',
      'unlisted.md: [views] line 7: "[[client openai=a | curl=b]]" needs a "clients" list in the page\'s frontmatter',
    ],
  );
});

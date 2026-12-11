import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Contribute } from "./contribute";
import { Footer } from "./footer";
import { Hero } from "./hero";
import { Logo } from "./icons";

test("published docs use the Artificial Analysis mark, Tokedex name and gateway API-key name", async () => {
  const logo = renderToStaticMarkup(<Logo />);
  const footer = renderToStaticMarkup(<Footer />);
  const hero = renderToStaticMarkup(await Hero());
  const icon = await readFile(new URL("../app/icon.svg", import.meta.url), "utf8");

  assert.match(logo, /aria-label="Tokedex home"/);
  assert.match(logo, /class="logo-word">Tokedex<\/span>/);
  assert.match(footer, /class="footer-word">Tokedex<\/span>/);
  assert.match(footer, /Built by <a href="https:\/\/artificialanalysis\.ai" target="_blank" rel="noopener noreferrer">Artificial Analysis<\/a>/);
  assert.match(hero, /TOKEDEX_API_KEY/);
  assert.doesNotMatch(hero, /AA_ROUTER_API_KEY/);

  const paths = (svg: string) => [...svg.matchAll(/<path d="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(paths(logo).length, 4);
  assert.deepEqual(paths(icon), paths(logo), "header and favicon share the same mark");
});

test("the home page and footer point contributors to issues and CONTRIBUTING.md", () => {
  const contribute = renderToStaticMarkup(<Contribute />);
  const footer = renderToStaticMarkup(<Footer />);
  for (const html of [contribute, footer]) {
    assert.match(html, /href="https:\/\/github\.com\/ArtificialAnalysis\/tokedex\/issues(\/new)?"/);
    assert.match(html, /href="https:\/\/github\.com\/ArtificialAnalysis\/tokedex\/blob\/main\/CONTRIBUTING\.md"/);
  }
  assert.match(contribute, /does not accept pull requests/);
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../..", import.meta.url));
process.chdir(root);
const { docsVersion, getDoc, getStaticSlugs, getAllDocMeta } = await import("./content.ts");
const { expandExampleModels } = await import("./example-models.mjs");
const { SITE_VERSION } = await import("./nav-data.mjs");

test("the header shows dev until a release manifest accompanies the docs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "docs-version-"));
  try {
    const docs = path.join(directory, "docs-website");
    await mkdir(docs);
    assert.equal(docsVersion(docs), "dev");
    await writeFile(path.join(directory, "release.json"), JSON.stringify({ stable: SITE_VERSION.slice(1) }));
    assert.equal(docsVersion(docs), SITE_VERSION);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("raw publishing writes CLI twins, with example models filled in, into machine artifacts and leaves out unpublished pages", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "aa-docs-publication-"));
  try {
    await mkdir(path.join(directory, "content/cli"), { recursive: true });
    await mkdir(path.join(directory, "content/guides"), { recursive: true });
    await mkdir(path.join(directory, "public/guides"), { recursive: true });
    await mkdir(path.join(directory, "src/data"), { recursive: true });
    await writeFile(path.join(directory, "src/data/example-models.json"), JSON.stringify({ models: { router: "fixture/router-model" } }));
    await writeFile(path.join(directory, "content/cli/index.md"), "# Synthetic CLI overview\n\nsynthetic-cli-overview\n\n```sh\ntdx call {{models.router}}\n```\n");
    await writeFile(path.join(directory, "content/cli/reference.md"), "# Synthetic reference\n\nsynthetic-cli-reference\n");
    await writeFile(path.join(directory, "content/guides/contributing.md"), "# Unpublished guide\n\nsynthetic-unpublished-guide\n");
    await writeFile(path.join(directory, "public/guides/contributing.md"), "stale-guide-twin");
    await promisify(execFile)(process.execPath, [path.join(root, "scripts/generate-raw-md.mjs")], {
      cwd: directory, env: {},
    });
    await assert.rejects(access(path.join(directory, "public/guides/contributing.md")), { code: "ENOENT" });
    assert.match(await readFile(path.join(directory, "public/cli.md"), "utf8"), /synthetic-cli-overview[\s\S]*tdx call fixture\/router-model\n/);
    assert.match(await readFile(path.join(directory, "public/cli/reference.md"), "utf8"), /synthetic-cli-reference/);
    const llms = await readFile(path.join(directory, "public/llms.txt"), "utf8");
    assert.match(llms, /https:\/\/tokedex\.artificialanalysis\.ai\/cli\.md/);
    assert.match(llms, /https:\/\/tokedex\.artificialanalysis\.ai\/cli\/reference\.md/);
    const full = await readFile(path.join(directory, "public/llms-full.txt"), "utf8");
    assert.match(full, /synthetic-cli-overview/);
    assert.match(full, /synthetic-cli-reference/);
    assert.match(full, /tdx call fixture\/router-model\n/);
    assert.doesNotMatch(full, /\{\{models\./);
    for (const output of [llms, full]) assert.doesNotMatch(output, /guides\/|synthetic-unpublished-guide/);
    const searchIndex = JSON.parse(await readFile(path.join(directory, "public/search-index.json"), "utf8"));
    assert.deepEqual(searchIndex.pages.map((page: { href: string }) => page.href), ["/cli", "/cli/reference"]);
    assert.doesNotMatch(JSON.stringify(searchIndex), /synthetic-unpublished-guide/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unknown or malformed example model token fails instead of reaching a reader", () => {
  const models = { router: "fixture/router-model" };
  assert.equal(expandExampleModels("model: '{{models.router}}'", models), "model: 'fixture/router-model'");
  for (const token of ["{{models.openai}}", "{{ models.router }}", "{{models.router-model}}"]) {
    assert.throws(() => expandExampleModels(token, models), /unknown example model/);
  }
});

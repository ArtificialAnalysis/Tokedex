// The model ids that router-facing samples call. A page writes `{{models.<key>}}`
// and every reader of the Markdown (this site, its raw twins, the gateway
// dashboard's documentation and the docs sample checker) expands it
// from src/data/example-models.json, which `pnpm -C typescript export:docs-data`
// derives from the compiled catalogue.
import { readFileSync } from "node:fs";
import path from "node:path";

/** The values by key, read from the docs-website directory. */
export function readExampleModels(docsDir) {
  return JSON.parse(readFileSync(path.join(docsDir, "src", "data", "example-models.json"), "utf8")).models;
}

/** Replace each `{{models.<key>}}`; an unknown key or a malformed token throws, so the build fails. */
export function expandExampleModels(text, models, where = "Markdown") {
  return text.replace(/\{\{\s*models\b[^}]*\}\}/g, (token) => {
    const key = /^\{\{models\.([A-Za-z]+)\}\}$/.exec(token)?.[1];
    if (key === undefined || !Object.hasOwn(models, key)) throw new Error(`${where}: unknown example model ${token}`);
    return models[key];
  });
}

// A temporary copy of the committed recording-cover baseline with one witness
// retired, shared by the proposal CLI tests.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeStaleBaseline(root: string): Promise<string> {
  const path = join(root, "baseline.json");
  const baseline = JSON.parse(
    await readFile(
      new URL("../mock/recording-cover-data.json", import.meta.url),
      "utf8",
    ),
  );
  baseline.assignments[0].witness.model = "retired-model";
  await writeFile(path, JSON.stringify(baseline));
  return path;
}

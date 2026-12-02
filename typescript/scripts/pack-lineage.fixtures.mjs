import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const syntheticLineage = `${JSON.stringify({
  schemaVersion: "catalogue-predecessors.v1",
  target: `sha256:${"a".repeat(64)}`,
  predecessors: [{ digest: `sha256:${"b".repeat(64)}` }],
}, null, 2)}\n`;

/** Replace only lineage; the packer still consumes the other built assets unchanged. */
export function stageSyntheticLineage(directory) {
  const input = join(directory, "generated-input");
  mkdirSync(input);
  writeFileSync(join(input, "predecessors.v1.json"), syntheticLineage);
  return input;
}

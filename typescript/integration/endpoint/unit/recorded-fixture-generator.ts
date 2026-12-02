import { readFile } from "node:fs/promises";
import { generateFixtures as generate } from "../mock/generate-fixtures.ts";
import { COMPILED_NATIVE_WIRES } from "../mock/providers.ts";

/** These older distillation tests admit their own synthetic recording inputs. */
export async function generateFixtures(
  recordingPath: string,
  root: string,
  options: { keys?: readonly string[] } = {},
) {
  const rows = (await readFile(recordingPath, "utf8"))
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const authority = {
    deployments: rows
      .filter((row) => typeof row.request_model === "string")
      .map((row) => ({
        providerId: row.provider ?? "openai",
        upstreamModelId: row.request_model,
        operations: [
          {
            providerDialectId: Object.entries(COMPILED_NATIVE_WIRES).find(
              ([, wire]) => wire === (row.wire ?? "responses"),
            )![0],
          },
        ],
      })),
  };
  return generate(recordingPath, root, { ...options, authority });
}

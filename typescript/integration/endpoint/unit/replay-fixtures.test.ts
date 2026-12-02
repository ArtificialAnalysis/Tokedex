// The replay fixture store and the two reviewed inventories beside it, checked
// against what the shipped catalogue derives. A derived inventory that moves
// fails until someone reviews it: rerun this file with `-u` to rewrite the JSON
// file, then review its diff.
import { fileURLToPath } from "node:url";

import { format } from "prettier";
import { expect, test } from "vitest";

import { readCatalogue } from "../config/catalogue.ts";
import { buildMatrix, isReasoningToolCell } from "../matrix/cells.ts";
import { continuationLossStateModels } from "../matrix/continuation-loss-cells.ts";
import { checkFixtures } from "../mock/fixture-authority.ts";
import { loadRecordingCover } from "../mock/propose-recording-cover.ts";

// Deriving the cover resolves every replay lane's scope, so the two cases that
// need it share one derivation.
let cover: ReturnType<typeof loadRecordingCover> | undefined;
const recordingCover = () => (cover ??= loadRecordingCover());

const reviewed = (name: string) =>
  fileURLToPath(new URL(`../mock/${name}`, import.meta.url));

/** A reviewed inventory as it is committed: sorted, formatted by prettier. */
const committed = (entries: readonly string[], parse = false) =>
  format(
    JSON.stringify(
      [...entries]
        .sort()
        .map((entry) => (parse ? (JSON.parse(entry) as unknown) : entry)),
    ),
    { parser: "json" },
  );

test("the reviewed reasoning-tool selection is the one the shipped matrix derives", async () => {
  const selected = (await buildMatrix())
    .filter(isReasoningToolCell)
    .map((cell) => cell.id);
  await expect(await committed(selected)).toMatchFileSnapshot(
    reviewed("reasoning-tool-required.json"),
  );
});

test("the reviewed recording requirements are the ones the shipped recording cover derives", async () => {
  const { required } = await recordingCover();
  await expect(await committed(required, true)).toMatchFileSnapshot(
    reviewed("recording-cover-required.json"),
  );
});

// The continuation-loss thinking cells run on the first single-credential
// Claude models; a host joining one of their Groups moves them here.
test("the reviewed continuation-loss thinking-state models are the ones the shipped catalogue derives", async () => {
  await expect(
    await format(
      JSON.stringify(continuationLossStateModels(readCatalogue().compiled)),
      { parser: "json" },
    ),
  ).toMatchFileSnapshot(reviewed("continuation-loss-state-models.json"));
});

test("the committed replay fixtures satisfy the shipped fixture authority", async () => {
  const authority = {
    ...readCatalogue().compiled,
    recordingCover: await recordingCover(),
  };
  expect(await checkFixtures(authority)).toBeGreaterThan(0);
});

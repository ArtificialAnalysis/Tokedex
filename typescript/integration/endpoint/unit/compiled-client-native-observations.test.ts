import { fixtureValue } from "./fixture-values.ts";
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  projectedNativeFacts,
  projectedReadHasResult,
  closedProjectedObservation,
} from "../targets/compiled-client-native-observations.ts";

const context = {
  providerDialectId: "google.generate-content",
  model: "gemini-3.5-flash",
  stream: false,
};
export type FixtureBody = {
  contents: {
    role: string;
    parts: {
      text?: string;
      functionCall?: { id: string; name: string; args: { file_path: string } };
      thoughtSignature?: string;
      functionResponse?: {
        id?: string;
        name: string;
        response: { result: string };
      };
      inlineData?: { mimeType: string; data: string };
    }[];
  }[];
};
const body = (): FixtureBody => ({
  contents: [
    { role: "user", parts: [{ text: "initial fixture marker" }] },
    {
      role: "model",
      parts: [
        {
          functionCall: {
            id: "read-image",
            name: "Read",
            args: { file_path: "/fixture.png" },
          },
          thoughtSignature: "opaque-google-signature",
        },
      ],
    },
    {
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "Read",
            response: { result: "exact-result" },
          },
        },
        { inlineData: { mimeType: "image/png", data: "aW1hZ2U=" } },
      ],
    },
  ],
});
const observe = (facts: ReturnType<typeof projectedNativeFacts>) =>
  closedProjectedObservation(facts, {
    imagePath: "/fixture.png",
    imageToolId: "read-image",
    initialUserMarker: "initial fixture marker",
  });

test("Google observation resolves one pending native call without changing source bytes", () => {
  const source = body();
  const before = JSON.stringify(source);
  const facts = projectedNativeFacts(source, context);
  assert.equal(JSON.stringify(source), before);
  assert.equal(
    projectedReadHasResult(
      facts,
      "/fixture.png",
      "read-image",
      "exact-result",
      (value) => {
        assert.equal(typeof value, "string");
        return value as string;
      },
    ),
    true,
  );
  assert.equal(
    projectedReadHasResult(facts, "/wrong.png", "read-image"),
    false,
  );
  assert.equal(
    projectedReadHasResult(
      facts,
      "/fixture.png",
      "read-image",
      "wrong-result",
      (value) => {
        assert.equal(typeof value, "string");
        return value as string;
      },
    ),
    false,
  );
  assert.equal(observe(facts).continuation, true);
  assert.equal(observe(facts).imageFromLinkedToolResult, true);
  assert.equal(fixtureValue(observe(facts).image).bytes, 5);
});

test("unrelated images and absent history cannot satisfy linked continuation", () => {
  const source = body();
  source.contents[2].parts.splice(1, 0, { text: "unrelated content boundary" });
  assert.equal(
    observe(projectedNativeFacts(source, context)).imageFromLinkedToolResult,
    false,
  );
  source.contents[0].parts[0].text = "wrong initial marker";
  assert.equal(
    observe(projectedNativeFacts(source, context)).continuation,
    false,
  );
});

test("ambiguous, duplicated and unlinked Google results reject", () => {
  const mutations: ((source: FixtureBody) => void)[] = [
    (source) =>
      source.contents[1].parts.push({
        functionCall: {
          id: "other-read",
          name: "Read",
          args: { file_path: "/other" },
        },
      }),
    (source) => source.contents[2].parts.push(source.contents[2].parts[0]),
    (source) => {
      fixtureValue(source.contents[2].parts[0].functionResponse).id = "unknown";
    },
    (source) => {
      fixtureValue(source.contents[2].parts[0].functionResponse).name = "wrong";
    },
    (source) => {
      [source.contents[1], source.contents[2]] = [
        source.contents[2],
        source.contents[1],
      ];
    },
  ];
  for (const mutate of mutations) {
    const source = body();
    mutate(source);
    assert.throws(() => projectedNativeFacts(source, context));
  }
});

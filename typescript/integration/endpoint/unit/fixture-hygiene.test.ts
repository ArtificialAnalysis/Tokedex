import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { CELL_WORKSPACE_PREFIX, INTEGRATION_ROOT } from "../config/paths.ts";
import {
  HOME_DIRECTORY_ANYWHERE,
  namesRecorderLayout,
  IANA_ZONE,
  RUN_LOCAL_PATH,
  scrubFixtureStrings,
  scrubHomeDirectories,
  scrubTimeZone,
} from "../mock/fixture-hygiene.ts";
import { generateFixtures } from "./recorded-fixture-generator.ts";

const FIXTURES = join(INTEGRATION_ROOT, "mock", "fixtures");

async function fixtureFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? fixtureFiles(join(directory, entry.name))
        : [join(directory, entry.name)],
    ),
  );
  return files.flat();
}

test("no committed mock fixture records an operator's home directory", async () => {
  const offenders: string[] = [];
  const files = await fixtureFiles(FIXTURES);
  // A scan that finds no fixture would hold vacuously.
  assert.ok(files.length >= 30, `only ${files.length} fixtures found`);
  for (const file of files) {
    const matches = (await readFile(file, "utf8")).match(
      HOME_DIRECTORY_ANYWHERE,
    );
    if (matches !== null) {
      offenders.push(`${file.slice(FIXTURES.length + 1)}: ${matches.length}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "a fixture quotes a /Users/<name>/ or /home/<name>/ path; regenerate it through mockgen, which writes ~/ instead",
  );
});

test("no committed mock fixture names a record run's cell workspace or runtime directory", async () => {
  const offenders: string[] = [];
  const files = await fixtureFiles(FIXTURES);
  assert.ok(files.length >= 30, `only ${files.length} fixtures found`);
  for (const file of files) {
    const matches = (await readFile(file, "utf8")).match(RUN_LOCAL_PATH);
    if (matches !== null) {
      offenders.push(`${file.slice(FIXTURES.length + 1)}: ${matches.length}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "a fixture quotes the record run's own working or runtime directory; rule on it before committing",
  );
});

test("no committed mock fixture names the recorder's checkout or its project", async () => {
  const offenders: string[] = [];
  const files = await fixtureFiles(FIXTURES);
  assert.ok(files.length >= 30, `only ${files.length} fixtures found`);
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap(strings)
        : value !== null && typeof value === "object"
          ? Object.values(value).flatMap(strings)
          : [];
  for (const file of files) {
    const found = strings(JSON.parse(await readFile(file, "utf8"))).filter(
      namesRecorderLayout,
    ).length;
    if (found > 0)
      offenders.push(`${file.slice(FIXTURES.length + 1)}: ${found}`);
  }
  assert.deepEqual(
    offenders,
    [],
    "a fixture quotes a home path below ~/, or the recorder's checkout or project; regenerate it through mockgen, which writes <checkout> and <project> instead",
  );
});

test("the scrub writes a checkout path that starts with the project's name as <checkout>", () => {
  const project = CELL_WORKSPACE_PREFIX.slice(
    0,
    CELL_WORKSPACE_PREFIX.indexOf("-endpoint-cell-"),
  );
  assert.equal(
    scrubFixtureStrings(
      `a worktree path (${project}/lane-q/typescript/integration/endpoint) but`,
    ),
    "a worktree path (<checkout>) but",
  );
  assert.equal(
    scrubFixtureStrings(`under ${project}/worktrees/lane-q/x`),
    "under <checkout>",
  );
  assert.equal(
    scrubFixtureStrings(`the ${project}/docs page`),
    "the <project>/docs page",
  );
});

test("the scrub takes a home directory after a quote, space, backtick, newline, tab or file://", () => {
  for (const [before, after] of [
    ['{"workdir":"/Users/someone/work/repo"}', '{"workdir":"~/work/repo"}'],
    ["cd /home/someone/src && ls", "cd ~/src && ls"],
    ["run `/Users/other/x`", "run `~/x`"],
    ["CWD:\n/Users/alice/work/x", "CWD:\n~/work/x"],
    ["dir\t/home/bob/src", "dir\t~/src"],
    ["file:///Users/alice/notes.md", "file://~/notes.md"],
  ]) {
    assert.equal(scrubHomeDirectories(before), after, before);
  }
});

test("the scrub writes a home path to a git worktree or to the endpoint suite's own checkout as <checkout>", () => {
  // Model output can describe where the record run sits, as compaction
  // summaries do; the checkout's path names the recorder's own layout.
  for (const [before, after] of [
    [
      "the project is likely `~/work/worktrees/lane-x/tokedex/typescript/integration/endpoint` — i.e.",
      "the project is likely `<checkout>` — i.e.",
    ],
    [
      "a worktree path ~/work/worktrees/lane-x/... typescript/integration/endpoint",
      "a worktree path <checkout> typescript/integration/endpoint",
    ],
    [
      "under ~/src/some-repo/typescript/integration/endpoint/...",
      "under <checkout>",
    ],
    ["cwd /Users/someone/work/worktrees/lane-y/x", "cwd <checkout>"],
    ["line one\n~/work/worktrees/lane-z", "line one\n<checkout>"],
  ]) {
    assert.equal(scrubFixtureStrings(before), after, before);
  }
  for (const kept of [
    "~/work/repo",
    "CWD:\n~/work/x",
    "~/notes.md",
    "https://example.com/u/worktrees/x",
    "typescript/integration/endpoint",
  ]) {
    assert.equal(scrubFixtureStrings(kept), kept, kept);
  }
});

test("the scrub takes a path after an escaped newline in JSON nested in a string value, and keeps that JSON valid", () => {
  const value = {
    arguments: JSON.stringify({ text: "line one\n/Users/alice/work/x" }),
  };
  const scrubbed = scrubFixtureStrings(value);
  assert.equal(scrubbed.arguments, '{"text":"line one\\n~/work/x"}');
  assert.deepEqual(JSON.parse(scrubbed.arguments), {
    text: "line one\n~/work/x",
  });
  assert.equal(JSON.stringify(scrubbed).match(HOME_DIRECTORY_ANYWHERE), null);
  // A URL host still keeps its path, escape or not.
  for (const kept of [
    "https://example.com/Users/alice/repo",
    JSON.stringify({ url: "see:\nhttps://example.com/Users/alice/repo" }),
  ]) {
    assert.equal(scrubHomeDirectories(kept), kept, kept);
  }
});

function recordingWith(text: string) {
  return `${JSON.stringify({
    method: "POST",
    path: "/v1/responses",
    request_body: { input: "prompt", model: "gpt-4o-mini" },
    request_model: "gpt-4o-mini",
    response_body: {
      created_at: 1_788_000_000,
      id: "resp_one-shot",
      model: "gpt-4o-mini",
      object: "response",
      output: [
        {
          content: [{ annotations: [], text, type: "output_text" }],
          role: "assistant",
          type: "message",
        },
      ],
      status: "completed",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
    response_status: 200,
    scenario: "one-shot",
    timestamp: "t1",
  })}\n`;
}

test("the fixture generator writes a recorded home directory as ~/, after a newline or tab too", async () => {
  const root = await mkdtemp(join(tmpdir(), "mockgen-hygiene-"));
  try {
    const recordingPath = join(root, "recording.jsonl");
    await writeFile(
      recordingPath,
      recordingWith(
        "AA_MATRIX_ONE_SHOT_419 from /Users/someone/work/repo\nCWD:\n/Users/alice/work/x\tdir\t/home/bob/src",
      ),
      "utf8",
    );
    const [written] = await generateFixtures(
      recordingPath,
      join(root, "fixtures"),
      { keys: ["one-shot"] },
    );
    assert.ok(written);
    const stored = await readFile(written, "utf8");
    assert.equal(stored.match(HOME_DIRECTORY_ANYWHERE), null);
    assert.match(
      stored,
      /AA_MATRIX_ONE_SHOT_419 from ~\/work\/repo\\nCWD:\\n~\/work\/x\\tdir\\t~\/src/u,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a secret in a home directory's user name stops the generator before the scrub can hide it", async () => {
  const root = await mkdtemp(join(tmpdir(), "mockgen-hygiene-secret-"));
  try {
    const recordingPath = join(root, "recording.jsonl");
    await writeFile(
      recordingPath,
      recordingWith("AA_MATRIX_ONE_SHOT_419 in /Users/sk-abcdefgh12345678/x"),
      "utf8",
    );
    await assert.rejects(
      () =>
        generateFixtures(recordingPath, join(root, "fixtures"), {
          keys: ["one-shot"],
        }),
      /secret/u,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("no committed mock fixture names a time zone", async () => {
  const offenders: string[] = [];
  const files = await fixtureFiles(FIXTURES);
  assert.ok(files.length >= 30, `only ${files.length} fixtures found`);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    // Any zone name, and this machine's own zone as the scrub would take it:
    // on the recorder's machine that catches its city too.
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const matches = [
      ...(text.match(IANA_ZONE) ?? []),
      ...(scrubTimeZone(text, zone) === text ? [] : [zone]),
    ];
    if (matches.length > 0) {
      offenders.push(`${file.slice(FIXTURES.length + 1)}: ${matches.length}`);
    }
  }
  assert.deepEqual(offenders, [], "a fixture names a time zone");
});

test("the scrub replaces a cell's working directory and the recorder's own time zone", () => {
  const zone = "Europe/Lisbon";
  assert.deepEqual(
    scrubFixtureStrings(
      {
        summary:
          "- Environment: macOS (zsh shell), Lisbon timezone\n- Working directory: `/private/var/folders/v7/x/T/aa-router-endpoint-cell-EFP9HQ`",
        arguments: JSON.stringify({
          cmd: "cat /tmp/aa-router-endpoint-cell-Ab12/AA_MATRIX_PADDING_731.txt",
          tz: "Europe/Lisbon",
        }),
      },
      zone,
    ),
    {
      summary:
        "- Environment: macOS (zsh shell), <timezone> timezone\n- Working directory: `<cell workspace>`",
      arguments: JSON.stringify({
        cmd: "cat <cell workspace>/AA_MATRIX_PADDING_731.txt",
        tz: "<timezone>",
      }),
    },
  );
  assert.equal(
    scrubFixtureStrings(
      "/private/var/folders/.../T/aa-router-endpoint-cell-...",
      zone,
    ),
    "<cell workspace>",
  );
  // Another recorder's zone, its city with a space, and zones naming no place.
  assert.equal(
    scrubTimeZone("New York time, America/New_York", "America/New_York"),
    "<timezone> time, <timezone>",
  );
  for (const zone of ["UTC", "Etc/UTC", "Etc/GMT+10"]) {
    assert.equal(
      scrubTimeZone("UTC noon in Lisbon", zone),
      "UTC noon in Lisbon",
    );
  }
  // A client's home under the runtime directory, and Copilot's session id
  // under it; any other runtime path is left for the detector.
  assert.deepEqual(
    scrubFixtureStrings(
      {
        instructions:
          "Session folder: /repo/typescript/integration/endpoint/.local/runtime/run-IOHcdl/copilot-cli-Ly1nZK/copilot/session-state/b4cd0e39-9941-48b0-b4f2-ec2a03d73e90\n\nContents",
        home: "/r/.local/runtime/run-Ab12Cd/claude-cli-compiled-client-Q1w2E3/x",
        other: "/r/.local/runtime/run-Ab12Cd/notes.txt",
      },
      zone,
    ),
    {
      instructions:
        "Session folder: <client home>/copilot/session-state/<session>\n\nContents",
      home: "<client home>/x",
      other: "/r/.local/runtime/run-Ab12Cd/notes.txt",
    },
  );
  // A relative path and a padding file name stay as they are.
  assert.deepEqual(
    scrubFixtureStrings({ cmd: "cat AA_MATRIX_PADDING_731.txt" }, zone),
    {
      cmd: "cat AA_MATRIX_PADDING_731.txt",
    },
  );
});

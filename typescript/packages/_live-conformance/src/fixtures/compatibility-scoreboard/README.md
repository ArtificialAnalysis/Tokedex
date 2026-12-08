# Compatibility-scoreboard capture fixtures

The built Node CLI capture used to run one node:test file and read Node's TAP
reporter. It now runs the Vitest part files of `self-host:post-sdk` and reads
Vitest's JSON reporter. These two files prove that, for the same passing run,
the evidence it mints is unchanged (`compatibility-scoreboard.test.ts`, "a
recorded Vitest report of the built Node CLI runner maps to the evidence the TAP
capture wrote").

- `node-tap-capture-evidence.json`: the evidence the TAP capture minted
  (`JSON.stringify(evidence, null, 2)`) from a recorded run of the former
  `post-sdk/built-node-cli.gateway-artifact.ts` (187 node:test results, all
  passing), for the test file's synthetic source.
- `node-vitest-report.json`: a recorded Vitest JSON report of all the passing
  `built-node-cli.*.gateway-artifact.ts` parts, kept to
  what the capture reads: file names relative to the repository, and each test's
  suite titles, title, full name and status. Timings and failure text are
  dropped.

The test compares the surviving TAP evidence rows against the current Vitest
mapping using the current catalogue's source digest, compiled revision and
compiled digest. When a catalogue change alters the text/stream or rich
representatives, refresh the Vitest report and remove rows for retired
representatives from the historical TAP evidence. Newly selected cells have
Vitest evidence only. Git commit `7346aa1ec` contains the TAP capture
(`compatibility-scoreboard.ts`) and the single node:test file
(`post-sdk/built-node-cli.gateway-artifact.ts`). Run that file with
`node --import tsx --test --test-reporter=tap` and feed the TAP through the
capture's parsers and `projectGatewayEvidence` for the test's source. Record the
report with the capture's own command, from `typescript/`:

```sh
pnpm exec vitest run --project self-host:post-sdk built-node-cli. --reporter=json --outputFile=<report.json>
```

The self-host workflow also saves the JSON report of its passing Node artifact
job for one day, as the artifact named `post-sdk-node-report`. It is the report
the command above writes: check that every Node part appears and every test
passed, and retain the fields listed above.

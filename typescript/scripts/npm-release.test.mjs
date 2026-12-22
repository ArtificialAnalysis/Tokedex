import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished, test } from "vitest";
import { parse } from "yaml";
import { prepareExecutable } from "../packages/gateway/scripts/pack-executable.mjs";
import {
  PUBLISHED_POLL_MS, PUBLISHED_WAIT_MS, PUBLISH_RETRY_DELAYS_MS,
  matchesPublishedIntegrity, publishRelease, readRelease, releaseVersion,
} from "./npm-release.mjs";
import { stageSyntheticLineage, syntheticLineage } from "./pack-lineage.fixtures.mjs";
import { copyPublicTree } from "./workspace-copy.fixtures.mjs";

function fixture(version = "1.2.3") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "npm-sdk-release-test-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const packages = [
    { name: "@tokedex/example-support", version, dependencies: {} },
    { name: "@tokedex/sdk", version, dependencies: { "@tokedex/example-support": version } },
    { name: "@tokedex/gateway", version, exports: {}, bin: { "tokedex-gateway": "./dist/cli.js" } },
    { name: "@tokedex/cli", version, dependencies: { undici: "^7.30.1" } },
  ].map((manifest, index) => {
    const source = join(root, `source-${index}`);
    mkdirSync(join(source, "package"), { recursive: true });
    writeFileSync(join(source, "package/package.json"), JSON.stringify(manifest));
    if (manifest.name === "@tokedex/gateway") {
      mkdirSync(join(source, "package/dist"));
      writeFileSync(join(source, "package/dist/release.json"), JSON.stringify({ version }));
    }
    const file = `package-${index}.tgz`;
    execFileSync("tar", ["-czf", join(root, file), "-C", source, "package"]);
    return {
      name: manifest.name, version: manifest.version, file,
      sha256: createHash("sha256").update(readFileSync(join(root, file))).digest("hex"),
    };
  });
  const manifest = {
    schema: "tokedex.sdk-package-set/v1", roots: ["@tokedex/sdk", "@tokedex/gateway", "@tokedex/cli"], packages,
    release: { tag: `v${version}`, version, distTag: "latest", commit: "example-commit" },
  };
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
  return { root, manifest };
}

const absent = () => ({ status: 1, stdout: JSON.stringify({ error: { code: "E404" } }) });
const success = () => ({ status: 0, stdout: "{}" });
// `npm access get status <name> --registry <url> --json` names the package in args[3].
const access = (args, status = "public") => ({ status: 0, stdout: JSON.stringify({ [args[3]]: status }) });

test("release tags produce synchronized stable and prerelease versions", () => {
  assert.deepEqual(releaseVersion("v1.2.3"), { version: "1.2.3", distTag: "latest" });
  assert.deepEqual(releaseVersion("v0.1.0-beta.2"), { version: "0.1.0-beta.2", distTag: "next" });
  for (const tag of [undefined, "", "1.2.3", "v01.2.3", "v1.2", "v1.2.3-beta.01", "v1.2.3/../other", "v1.2.3\n"]) {
    assert.throws(() => releaseVersion(tag), /Expected a release tag/u);
  }
});

test("publishes verified tarballs in dependency order after checking all versions", () => {
  const { root, manifest } = fixture();
  const calls = [];
  publishRelease(root, {
    run(command, args) {
      calls.push({ command, args });
      if (args[0] === "access") return access(args);
      return args[0] === "view" ? absent() : success();
    },
  });
  const count = manifest.packages.length;
  assert.deepEqual(calls.map((call) => call.args[0]), [
    ...Array(count).fill("view"), ...Array(count).fill("publish"), ...Array(count).fill("access"),
  ]);
  for (const [index, artifact] of manifest.packages.entries()) {
    assert.equal(calls[index].command, "npm");
    assert.deepEqual(calls[index].args, ["view", `${artifact.name}@1.2.3`, "dist.integrity", "--registry", "https://registry.npmjs.org/", "--json"]);
    assert.deepEqual(calls[index + count].args, [
      "publish", join(root, artifact.file), "--access", "public", "--tag", "latest",
      "--ignore-scripts", "--registry", "https://registry.npmjs.org/", "--json",
    ]);
    assert.deepEqual(calls[index + 2 * count].args, [
      "access", "get", "status", artifact.name, "--registry", "https://registry.npmjs.org/", "--json",
    ]);
  }
});

test("fails after publishing when any package in the public family is private", () => {
  const { root, manifest } = fixture();
  const published = [];
  assert.throws(() => publishRelease(root, {
    run(command, args) {
      if (args[0] === "view") return absent();
      if (args[0] === "access") {
        return access(args, ["@tokedex/sdk", "@tokedex/cli"].includes(args[3]) ? "private" : "public");
      }
      published.push(args[1]);
      return success();
    },
  }), /not public: @tokedex\/sdk, @tokedex\/cli\. An owner of the npm organization runs `npm access set status=public <package>`/u);
  assert.equal(published.length, manifest.packages.length);
});

test("checks access even when every version was already published", () => {
  const { root } = fixture();
  const release = readRelease(root);
  const integrity = new Map(release.packages.map((artifact) => [`${artifact.name}@${artifact.version}`, artifact.integrity]));
  assert.throws(() => publishRelease(root, {
    run(command, args) {
      if (args[0] === "view") return { status: 0, stdout: JSON.stringify(integrity.get(args[1])) };
      assert.equal(args[0], "access");
      return access(args, args[3] === "@tokedex/example-support" ? "private" : "public");
    },
  }), /not public: @tokedex\/example-support\./u);
});

test("fails when npm cannot report a package's access", () => {
  const { root } = fixture();
  for (const response of [
    { status: 1, stdout: "", stderr: "E401" },
    { status: 0, stdout: "not json" },
    { status: 0, stdout: JSON.stringify({ "@tokedex/other": "private" }) },
    { status: 0, stdout: JSON.stringify({ "@tokedex/example-support": "restricted" }) },
    { status: null, error: new Error("timeout") },
  ]) {
    assert.throws(() => publishRelease(root, {
      run(command, args) {
        if (args[0] === "view") return absent();
        return args[0] === "access" ? response : success();
      },
    }), /Cannot read the npm access of @tokedex\/example-support/u);
  }
});

test("resumes a partially published family only when existing bytes match", () => {
  const { root } = fixture();
  const release = readRelease(root);
  const published = [];
  publishRelease(root, {
    run(command, args) {
      if (args[0] === "view") {
        return args[1].startsWith("@tokedex/example-support@")
          ? { status: 0, stdout: JSON.stringify(release.packages[0].integrity) }
          : absent();
      }
      if (args[0] === "access") return access(args);
      published.push(args[1]);
      return success();
    },
  });
  assert.deepEqual(published, release.packages.slice(1).map((artifact) => artifact.filename));
});

test("accepts only the audited v0.1.0 custom-models README change", () => {
  const artifact = {
    name: "@tokedex/custom-models",
    version: "0.1.0",
    integrity: "sha512-KzLVPZiOYNwTSpaIliAOftRj5Qpe8YAdwFzi4ArZ64M0Q+WDkXArxQYfq7jlqPUr8vf6bOuOKc3INzt8jJw9Pw==",
  };
  const published = "sha512-CuimIUVm6U82avPViJcek7fSleOrFfhXt2yCs1WhhYR6aLwhE0aAPWRtCEFJlccCwcwxTouI53Vaw/5TdQ7mlA==";
  assert.equal(matchesPublishedIntegrity(artifact, published), true);
  assert.equal(matchesPublishedIntegrity(artifact, "sha512-different"), false);
  assert.equal(matchesPublishedIntegrity({ ...artifact, integrity: "sha512-different" }, published), false);
  assert.equal(matchesPublishedIntegrity({ ...artifact, version: "0.1.1" }, published), false);
  assert.equal(matchesPublishedIntegrity({ ...artifact, name: "@tokedex/core" }, published), false);
});

test("fails a conflicting version or registry authentication error before publishing", () => {
  const { root } = fixture();
  for (const response of [
    { status: 0, stdout: JSON.stringify("sha512-different") },
    { status: 1, stdout: JSON.stringify({ error: { code: "E401" } }) },
    { status: 1, stdout: "unavailable" },
    { status: null, error: new Error("timeout") },
  ]) {
    assert.throws(() => publishRelease(root, {
      run(command, args) {
        assert.equal(args[0], "view");
        return response;
      },
    }), /already exists with different bytes|Cannot check/u);
  }
});

test("stops when a package upload fails", () => {
  const { root } = fixture();
  let published = 0;
  assert.throws(() => publishRelease(root, {
    run(command, args) {
      if (args[0] === "view") return absent();
      published += 1;
      return published === 1 ? success() : { status: 1, stderr: "registry unavailable" };
    },
  }), /Publishing @tokedex\/sdk@1\.2\.3 failed/u);
  assert.equal(published, 2);
});

// What npm 11 prints for a publish the registry hasn't finished processing, and
// for a version it already holds.
const packumentConflict = (name) => ({
  status: 1,
  stderr: `npm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/${name.replace("/", "%2f")} - Failed to save packument.`,
});
const alreadyPublished = (name, version) => ({
  status: 1,
  stderr: `npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/${name.replace("/", "%2f")} - You cannot publish over the previously published versions: ${version}.`,
});

test("retries a publish npm refused for a reason that passes, then publishes the rest", () => {
  const { root, manifest } = fixture();
  const sleeps = [];
  const published = [];
  let conflicts = 2;
  publishRelease(root, {
    sleep: (ms) => sleeps.push(ms),
    run(command, args) {
      if (args[0] === "view") return absent();
      if (args[0] === "access") return access(args);
      if (args[1].endsWith(manifest.packages[1].file) && conflicts > 0) {
        conflicts -= 1;
        return packumentConflict(manifest.packages[1].name);
      }
      published.push(basename(args[1]));
      return success();
    },
  });
  assert.deepEqual(sleeps, PUBLISH_RETRY_DELAYS_MS.slice(0, 2));
  assert.deepEqual(published, manifest.packages.map((artifact) => artifact.file));
});

test("gives up on a publish npm keeps refusing, and never retries one it refused for good", () => {
  const { root } = fixture();
  for (const [response, attempts] of [
    [packumentConflict("@tokedex/example-support"), PUBLISH_RETRY_DELAYS_MS.length + 1],
    [{ status: 1, stderr: "npm error code E503\nnpm error 503 Service Unavailable" }, PUBLISH_RETRY_DELAYS_MS.length + 1],
    [{ status: 1, stderr: "npm error code E403\nnpm error 403 403 Forbidden - You do not have permission to publish" }, 1],
    [{ status: null, error: new Error("timeout") }, 1],
  ]) {
    const sleeps = [];
    let publishes = 0;
    assert.throws(() => publishRelease(root, {
      sleep: (ms) => sleeps.push(ms),
      run(command, args) {
        if (args[0] === "view") return absent();
        publishes += 1;
        return response;
      },
    }), new RegExp(`Publishing @tokedex/example-support@1\\.2\\.3 failed${attempts > 1 ? ` after ${attempts} attempts` : ":"}`, "u"));
    assert.equal(publishes, attempts);
    assert.deepEqual(sleeps, PUBLISH_RETRY_DELAYS_MS.slice(0, attempts - 1));
  }
});

test("waits for npm to show a version it refuses as already published, then checks its bytes", () => {
  const { root, manifest } = fixture();
  const release = readRelease(root);
  const sleeps = [];
  const polls = [];
  let hidden = 2;
  publishRelease(root, {
    sleep: (ms) => sleeps.push(ms),
    run(command, args) {
      if (args[0] === "access") return access(args);
      if (args[0] === "view") {
        if (!args.includes("--prefer-online")) return absent();
        polls.push(args[1]);
        if (hidden > 0) { hidden -= 1; return absent(); }
        return { status: 0, stdout: JSON.stringify(release.packages[0].integrity) };
      }
      return args[1].endsWith(manifest.packages[0].file)
        ? alreadyPublished(manifest.packages[0].name, "1.2.3")
        : success();
    },
  });
  assert.deepEqual(polls, Array(3).fill("@tokedex/example-support@1.2.3"));
  assert.deepEqual(sleeps, [PUBLISHED_POLL_MS, PUBLISHED_POLL_MS]);
});

test("fails a version npm refuses as already published when its bytes differ or npm never shows it", () => {
  const { root, manifest } = fixture();
  for (const [shown, error] of [
    [() => ({ status: 0, stdout: JSON.stringify("sha512-different") }), /@tokedex\/example-support@1\.2\.3 already exists with different bytes/u],
    [absent, /npm refuses @tokedex\/example-support@1\.2\.3 as already published but did not show it within 8 minutes\. Rerun the job/u],
  ]) {
    const sleeps = [];
    assert.throws(() => publishRelease(root, {
      sleep: (ms) => sleeps.push(ms),
      run(command, args) {
        if (args[0] === "view") return args.includes("--prefer-online") ? shown() : absent();
        assert.equal(args[1], join(root, manifest.packages[0].file));
        return alreadyPublished(manifest.packages[0].name, "1.2.3");
      },
    }), error);
    assert.equal(sleeps.reduce((total, ms) => total + ms, 0), shown === absent ? PUBLISHED_WAIT_MS : 0);
  }
});

test("rejects corrupt artifacts and unresolved package families before network calls", () => {
  const { root, manifest } = fixture();
  const run = () => assert.fail("registry was called");
  writeFileSync(join(root, manifest.packages.at(-1).file), "changed tarball");
  assert.throws(() => publishRelease(root, { run }), /checksum mismatch/u);
  manifest.packages.pop();
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
  assert.throws(() => publishRelease(root, { run }), /final CLI release artifact/u);
});

test("refuses a release rooted at the unscoped workspace package before contacting npm", () => {
  const { root, manifest } = fixture();
  manifest.roots = ["tokedex"];
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
  assert.throws(() => publishRelease(root, {
    run: () => assert.fail("registry was called"),
  }), /rooted at @tokedex\/sdk/u);
});

test("the tagged gateway requires compiled entries and builds only the dashboard before bundling", async () => {
  const root = mkdtempSync(join(tmpdir(), "gateway-release-inputs-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(new URL("../packages/gateway/package.json", import.meta.url), "utf8"));
  const calls = [];
  const run = async (args, cwd) => { calls.push({ args, cwd }); };
  for (const file of ["dist/index.js", "dist/cli.js", "dist/compiled/node.js"]) {
    await assert.rejects(prepareExecutable(root, manifest, run), /Missing gateway entrypoint.*build:refs/u);
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "export {};");
  }
  assert.deepEqual(calls, []);
  await prepareExecutable(root, manifest, run);
  assert.deepEqual(calls, [{ args: ["--filter", "@tokedex/gateway-dashboard", "build"], cwd: root }]);
});

test("prepares the real tagged SDK and CLI deterministically without changing source manifests", async () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "npm-sdk-release-pack-")));
  onTestFinished(() => rmSync(temporary, { recursive: true, force: true }));
  const liveDashboard = fileURLToPath(new URL("../packages/gateway-dashboard/dist", import.meta.url));
  const dashboardState = () => {
    try {
      const { ino, mtimeNs } = statSync(liveDashboard, { bigint: true });
      return `${ino}:${mtimeNs}`;
    } catch (error) {
      if (error.code === "ENOENT") return "absent";
      throw error;
    }
  };
  const liveDashboardBefore = dashboardState();
  const typescriptRoot = await copyPublicTree(join(temporary, "tokedex"));
  const inCopy = (command, args) => {
    const result = spawnSync(command, args, { cwd: typescriptRoot, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  };
  inCopy("pnpm", ["install", "--offline", "--frozen-lockfile"]);
  inCopy("pnpm", ["build:refs"]);
  const sdkPath = join(typescriptRoot, "packages/sdk/package.json");
  const cliPath = join(typescriptRoot, "packages/cli/package.json");
  const original = readFileSync(sdkPath, "utf8");
  const originalCli = readFileSync(cliPath, "utf8");
  const { repository, bugs } = JSON.parse(original);
  const input = stageSyntheticLineage(temporary);
  const pack = (directory) => {
    inCopy(process.execPath, [
      "scripts/npm-release.mjs", "prepare", "v2.3.4-beta.1", directory, "--generated-input-root", input,
    ]);
    return JSON.parse(readFileSync(join(directory, "manifest.json")));
  };
  const first = pack(join(temporary, "first"));
  const second = pack(join(temporary, "second"));
  assert.equal(readFileSync(sdkPath, "utf8"), original);
  assert.equal(readFileSync(cliPath, "utf8"), originalCli);
  assert.equal(dashboardState(), liveDashboardBefore, "preparing a release must not rebuild the live workspace's dashboard");
  assert.deepEqual(first, second);
  const release = readRelease(join(temporary, "first"));
  assert.deepEqual(release.manifest.roots, ["@tokedex/sdk", "@tokedex/gateway", "@tokedex/cli"]);
  assert.equal(release.packages.at(-2).name, "@tokedex/gateway");
  assert.equal(release.packages.at(-1).name, "@tokedex/cli");
  assert.equal(release.manifest.release.distTag, "next");
  const assets = release.packages.find((artifact) => artifact.name === "@tokedex/provider-runtime-assets");
  assert.ok(assets, "the tagged family must include the runtime assets");
  assert.equal(execFileSync("tar", ["-xzOf", assets.filename, "package/generated/predecessors.v1.json"], { encoding: "utf8" }), syntheticLineage);
  let sourceMaps = 0;
  for (const artifact of release.packages) {
    const packed = JSON.parse(execFileSync("tar", ["-xzOf", artifact.filename, "package/package.json"]));
    assert.equal(packed.version, "2.3.4-beta.1");
    assert.equal(packed.repository.url, repository.url);
    assert.equal(packed.bugs, bugs);
    assert.equal(packed.homepage, "https://tokedex.artificialanalysis.ai/");
    assert.ok(execFileSync("tar", ["-xzOf", artifact.filename, "package/LICENSE"]).length > 0);
    assert.ok(execFileSync("tar", ["-xzOf", artifact.filename, "package/README.md"]).length > 0);
    const extracted = join(temporary, artifact.name.replaceAll("/", "-"));
    mkdirSync(extracted);
    execFileSync("tar", ["-xzf", artifact.filename, "-C", extracted]);
    const packageRoot = join(extracted, "package");
    for (const filename of readdirSync(packageRoot, { recursive: true })) {
      if (!filename.endsWith(".map")) continue;
      const sourceMap = JSON.parse(readFileSync(join(packageRoot, filename), "utf8"));
      for (const source of sourceMap.sources) {
        const target = resolve(packageRoot, dirname(filename), sourceMap.sourceRoot ?? "", source);
        assert.ok(!relative(packageRoot, target).startsWith(".."), filename);
        assert.ok(readFileSync(target, "utf8").length > 0, filename);
      }
      sourceMaps += 1;
    }
    if (["@tokedex/core", "@tokedex/telemetry"].includes(artifact.name)) {
      const module = readFileSync(join(packageRoot, "dist/internal/package-version.js"), "utf8");
      assert.match(module, /PACKAGE_VERSION = "2\.3\.4-beta\.1"/u);
      const source = readFileSync(join(packageRoot, "src/internal/package-version.ts"), "utf8");
      assert.match(source, /PACKAGE_VERSION: string = "2\.3\.4-beta\.1"/u);
    }
    if (artifact.name === "@tokedex/sdk") {
      const readme = readFileSync(join(packageRoot, "README.md"), "utf8");
      assert.match(readme, /^npm install @tokedex\/sdk$/mu);
      assert.match(readme, /from '@tokedex\/sdk'/u);
      assert.match(readme, /\[Batch jobs\]\(https:\/\/tokedex\.artificialanalysis\.ai\/sdk\/batch\)/u);
    }
    if (artifact.name === "@tokedex/cli") {
      assert.deepEqual(packed.bin, JSON.parse(originalCli).bin);
      assert.equal(packed.gatewayExecutable, "@tokedex/gateway");
      assert.deepEqual(packed.dependencies, { undici: "^7.30.1" });
      assert.equal(packed.scripts, undefined);
      const readme = readFileSync(join(packageRoot, "README.md"), "utf8");
      assert.match(readme, /^npm install --global @tokedex\/cli$/mu);
    }
  }
  assert.ok(sourceMaps > 0);
  let published = 0;
  publishRelease(join(temporary, "first"), {
    run(command, args) {
      if (args[0] === "view") return absent();
      if (args[0] === "access") return access(args);
      assert.equal(args[args.indexOf("--access") + 1], "public");
      assert.equal(args[args.indexOf("--tag") + 1], "next");
      published += 1;
      return success();
    },
  });
  assert.equal(published, first.packages.length);
});

test("refuses to release a CLI without its matching gateway before contacting npm", () => {
  const { root, manifest } = fixture();
  manifest.packages.splice(-2, 1);
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
  assert.throws(() => publishRelease(root, { run: () => assert.fail("registry was called") }), /gateway/u);
});

test("rejects a CLI-only release before contacting npm", () => {
  const { root, manifest } = fixture("0.1.0");
  manifest.roots = ["@tokedex/cli"];
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
  assert.throws(() => publishRelease(root, { run: () => assert.fail("registry was called") }), /Expected a package family/u);
});

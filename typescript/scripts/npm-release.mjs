#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isInvokedAsMain } from "./invoked-as-main.mjs";
import { fileURLToPath } from "node:url";
import { packSdkDependencies } from "./pack-sdk-dependencies.mjs";

const registry = "https://registry.npmjs.org/";
const cliPackage = "@tokedex/cli";
const gatewayPackage = "@tokedex/gateway";
const releaseRoots = ["@tokedex/sdk", gatewayPackage, cliPackage];
const npmAccess = "public";

export function matchesPublishedIntegrity(artifact, publishedIntegrity) {
  if (publishedIntegrity === artifact.integrity) return true;
  // The first v0.1.0 run published custom-models before its README was updated
  // to the scoped SDK name. Accept only the two audited, README-only archives.
  return artifact.name === "@tokedex/custom-models" && artifact.version === "0.1.0" &&
    artifact.integrity === "sha512-KzLVPZiOYNwTSpaIliAOftRj5Qpe8YAdwFzi4ArZ64M0Q+WDkXArxQYfq7jlqPUr8vf6bOuOKc3INzt8jJw9Pw==" &&
    publishedIntegrity === "sha512-CuimIUVm6U82avPViJcek7fSleOrFfhXt2yCs1WhhYR6aLwhE0aAPWRtCEFJlccCwcwxTouI53Vaw/5TdQ7mlA==";
}

/** Derive the synchronized package version and distribution tag from a release tag. */
export function releaseVersion(tag) {
  const match = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?)$/u.exec(tag);
  if (!match || match[0] !== tag || match[2]?.split(".").some((part) => /^0\d+$/u.test(part))) {
    throw new Error("Expected a release tag such as v1.2.3 or v1.2.3-beta.1");
  }
  return { version: match[1], distTag: match[2] ? "next" : "latest" };
}

/** Pack the built packages at the release version without changing source manifests. */
export async function prepareRelease(tag, directory, { generatedInputRoot } = {}) {
  const release = releaseVersion(tag);
  const artifactRoot = resolve(directory);
  packSdkDependencies({
    rootPackages: ["tokedex", cliPackage],
    reuseBuilt: true,
    artifactRoot,
    releaseVersion: release.version,
    generatedInputRoot,
  });
  const manifestPath = join(artifactRoot, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const cli = manifest.packages.find((artifact) => artifact.name === cliPackage);
  if (!cli) throw new Error("Missing CLI release artifact");
  // Native SDK release jobs import releaseVersion without installing TypeScript dependencies.
  const { assertReleaseArchive } = await import("../packages/cli/scripts/release-boundary.ts");
  assertReleaseArchive(join(artifactRoot, cli.file));
  // The gateway inlines its workspace graph and ships the dashboard and
  // notices. Only its isolated packer can build that executable.
  execFileSync("corepack", ["pnpm", "--filter", gatewayPackage, "run", "package:tarball", "--",
    "--pack-destination", artifactRoot, "--version", release.version], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit",
  });
  const file = `tokedex-gateway-${release.version}.tgz`;
  const archive = join(artifactRoot, file);
  // Keep the gateway compressed. Its inlined catalogue is much larger than the CLI.
  manifest.roots = releaseRoots;
  manifest.packages.splice(-1, 0, {
    name: gatewayPackage, version: release.version, file,
    sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
  });
  manifest.release = { tag, ...release, commit: process.env.GITHUB_SHA ?? null };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Validate the complete artifact family before contacting the registry. */
export function readRelease(directory) {
  const root = realpathSync(directory);
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  if (manifest.schema !== "tokedex.sdk-package-set/v1" ||
      JSON.stringify(manifest.roots) !== JSON.stringify(releaseRoots) ||
      !Array.isArray(manifest.packages) || !manifest.packages.length) {
    throw new Error("Expected a package family rooted at @tokedex/sdk, @tokedex/gateway and @tokedex/cli");
  }
  const tag = manifest.release?.tag;
  const { version, distTag } = releaseVersion(tag);
  if (manifest.release.version !== version || manifest.release.distTag !== distTag) {
    throw new Error("Release metadata does not match its tag");
  }
  const packages = new Map();
  for (const artifact of manifest.packages) {
    if (typeof artifact.name !== "string" ||
        !artifact.name.startsWith("@tokedex/") ||
        packages.has(artifact.name) || artifact.version !== version ||
        typeof artifact.file !== "string" || basename(artifact.file) !== artifact.file ||
        !artifact.file.endsWith(".tgz") || !/^[a-f0-9]{64}$/u.test(artifact.sha256)) {
      throw new Error("Invalid or duplicate release artifact");
    }
    const filename = join(root, artifact.file);
    if (!lstatSync(filename).isFile()) throw new Error(`Expected a tarball for ${artifact.name}`);
    const bytes = readFileSync(filename);
    if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) {
      throw new Error(`Tarball checksum mismatch for ${artifact.name}`);
    }
    const packed = JSON.parse(execFileSync("tar", ["-xzOf", filename, "package/package.json"], {
      encoding: "utf8", maxBuffer: 1024 * 1024,
    }));
    if (packed.name !== artifact.name || packed.version !== version || packed.private) {
      throw new Error(`Tarball identity or publishability mismatch for ${artifact.name}`);
    }
    if (artifact.name === gatewayPackage) {
      const stamp = JSON.parse(execFileSync("tar", ["-xzOf", filename, "package/dist/release.json"]));
      if (stamp.version !== version || packed.bin?.["tokedex-gateway"] !== "./dist/cli.js" ||
          packed.scripts || packed.devDependencies || packed.main || !packed.exports || Object.keys(packed.exports).length) throw new Error("Expected the staged gateway executable");
    }
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, dependencyVersion] of Object.entries(packed[field] ?? {})) {
        if (typeof dependencyVersion !== "string" || dependencyVersion.startsWith("workspace:")) {
          throw new Error(`Unresolved dependency in ${artifact.name}`);
        }
        if ((name === "tokedex" || name.startsWith("@tokedex/")) &&
            (dependencyVersion !== version || !packages.has(name))) {
          throw new Error(`Missing, unordered or mismatched dependency ${name} in ${artifact.name}`);
        }
      }
    }
    packages.set(artifact.name, {
      ...artifact, filename,
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    });
  }
  if (!packages.has("@tokedex/sdk") || !packages.has(gatewayPackage) || [...packages.keys()].at(-1) !== cliPackage) {
    throw new Error("Expected the SDK facade, gateway and a final CLI release artifact");
  }
  return { root, manifest, packages: [...packages.values()] };
}

// The waits between attempts at one publish that npm refused for a reason that
// passes: a 409 when it hasn't finished processing an earlier publish (seen on
// a package's first version), a rate limit or a server error. They fit the
// release job's time limit.
export const PUBLISH_RETRY_DELAYS_MS = Object.freeze([10_000, 30_000, 60_000, 90_000]);
// How long to wait for `npm view` to show a version npm refuses to publish
// again as already published. npm has taken over fifteen minutes to show a
// new package's version, so the wait ends with an error that says to rerun.
export const PUBLISHED_POLL_MS = 30_000;
export const PUBLISHED_WAIT_MS = 8 * 60_000;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const npmOutput = (response) => `${response.stdout ?? ""}\n${response.stderr ?? ""}`;
const npmMessage = (response) => response.stderr || response.error?.message || response.stdout;
export const isTransientPublishFailure = (response) =>
  !response.error && /\b(?:E409|E429|E50[0234])\b/u.test(npmOutput(response));
export const isAlreadyPublished = (response) =>
  /\bcannot publish over the previously published versions?\b/iu.test(npmOutput(response));

/** Publish the package family after verifying already-published versions. */
export function publishRelease(directory, { run = spawnSync, sleep = sleepSync } = {}) {
  const { root, manifest, packages } = readRelease(directory);
  const options = { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 180_000 };
  const registryArgs = ["--registry", registry, "--json"];
  const pending = [];

  /** The version's published integrity, or undefined when npm doesn't show it. */
  const publishedIntegrity = (artifact, extra = []) => {
    const response = run("npm", ["view", `${artifact.name}@${artifact.version}`, "dist.integrity", ...registryArgs, ...extra], options);
    let value;
    try { value = JSON.parse(response.stdout); } catch { value = undefined; }
    if (response.error || (response.status !== 0 && value?.error?.code !== "E404")) {
      throw new Error(`Cannot check ${artifact.name}@${artifact.version} in npm: ${npmMessage(response)}`);
    }
    return response.status === 0 ? value : undefined;
  };
  const assertSameBytes = (artifact, integrity) => {
    if (!matchesPublishedIntegrity(artifact, integrity)) {
      throw new Error(`${artifact.name}@${artifact.version} already exists with different bytes`);
    }
  };

  // Check every version before uploading any package.
  for (const artifact of packages) {
    const integrity = publishedIntegrity(artifact);
    if (integrity === undefined) pending.push(artifact);
    else assertSameBytes(artifact, integrity);
  }

  if (pending.length === 0) {
    process.stdout.write(`Verified all ${packages.length} npm packages for ${manifest.release.version} are already published.\n`);
  }

  for (const artifact of pending) {
    for (let attempt = 1; ; attempt += 1) {
      const response = run("npm", [
        "publish", artifact.filename, "--access", npmAccess, "--tag", manifest.release.distTag,
        "--ignore-scripts", ...registryArgs,
      ], options);
      if (!response.error && response.status === 0) {
        process.stdout.write(`Published ${artifact.name}@${artifact.version}\n`);
        break;
      }
      if (isAlreadyPublished(response)) {
        // An earlier attempt or run published it, and `npm view` lags behind:
        // wait until it shows the version, read past npm's local cache.
        let integrity;
        for (let waited = 0; (integrity = publishedIntegrity(artifact, ["--prefer-online"])) === undefined; waited += PUBLISHED_POLL_MS) {
          if (waited >= PUBLISHED_WAIT_MS) {
            throw new Error(`npm refuses ${artifact.name}@${artifact.version} as already published but did not show it within ${PUBLISHED_WAIT_MS / 60_000} minutes. ` +
              `Rerun the job once \`npm view ${artifact.name}@${artifact.version}\` shows it.`);
          }
          sleep(PUBLISHED_POLL_MS);
        }
        assertSameBytes(artifact, integrity);
        process.stdout.write(`Verified ${artifact.name}@${artifact.version} is already published\n`);
        break;
      }
      if (!isTransientPublishFailure(response) || attempt > PUBLISH_RETRY_DELAYS_MS.length) {
        throw new Error(`Publishing ${artifact.name}@${artifact.version} failed${attempt > 1 ? ` after ${attempt} attempts` : ""}: ${npmMessage(response)}`);
      }
      const delay = PUBLISH_RETRY_DELAYS_MS[attempt - 1];
      process.stdout.write(`npm refused ${artifact.name}@${artifact.version} for now; retrying in ${delay / 1000}s\n`);
      sleep(delay);
    }
  }

  // v0.1.0 ended with 3 of its 13 packages public and 10 private. Check every
  // package, published by this run or not, so the family never ends split.
  const mismatched = [];
  for (const artifact of packages) {
    const response = run("npm", ["access", "get", "status", artifact.name, ...registryArgs], options);
    let value;
    try { value = JSON.parse(response.stdout)?.[artifact.name]; } catch { value = undefined; }
    if (response.error || response.status !== 0 || (value !== "public" && value !== "private")) {
      throw new Error(`Cannot read the npm access of ${artifact.name}: ${response.stderr || response.error?.message || response.stdout}`);
    }
    if (value !== npmAccess) mismatched.push(artifact.name);
  }
  if (mismatched.length) {
    throw new Error(`These npm packages are not ${npmAccess}: ${mismatched.join(", ")}. ` +
      `An owner of the npm organization runs \`npm access set status=${npmAccess} <package>\` for each one.`);
  }
  process.stdout.write(`Verified all ${packages.length} npm packages are ${npmAccess}.\n`);
}

if (isInvokedAsMain(import.meta.url)) {
  const [command, first, second, ...extra] = process.argv.slice(2);
  const inputOption = extra.length === 2 && extra[0] === "--generated-input-root";
  if (command === "prepare" && first && second && (!extra.length || inputOption)) {
    await prepareRelease(first, second, { generatedInputRoot: inputOption ? extra[1] : undefined });
  } else if (command === "publish" && first && second === undefined) publishRelease(first);
  else throw new Error("Usage: npm-release.mjs prepare <tag> <directory> | publish <directory>");
}

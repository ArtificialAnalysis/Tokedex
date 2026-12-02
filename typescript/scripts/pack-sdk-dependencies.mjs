#!/usr/bin/env node

// Build and materialize complete internal runtime graphs as package tarballs.
// The default roots supply the independent Worker's frozen package boundary.
// The npm release path selects tokedex and stamps its tagged package version.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * The manifest fields that affect a packed Worker runtime graph. JSON input is
 * validated for name/version before it enters this type.
 * @typedef {object} RuntimeManifest
 * @property {string} name
 * @property {string} version
 * @property {string[]=} files
 * @property {Record<string, string>=} dependencies
 * @property {Record<string, string>=} optionalDependencies
 * @property {Record<string, string>=} peerDependencies
 * @property {Record<string, string>=} devDependencies
 * @property {unknown=} main
 * @property {unknown=} exports
 * @property {unknown=} publishConfig
 * @property {unknown=} scripts
 * @property {{type?: string, url: string, directory?: string}=} repository
 * @property {unknown=} bugs
 */
/** @typedef {{directory: string, manifest: RuntimeManifest}} WorkspacePackage */
/** @typedef {"dependencies" | "optionalDependencies" | "peerDependencies"} RuntimeDependencyField */

const typescriptRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
/**
 * @param {{ outputRoot?: string, rootPackages?: string[], reuseBuilt?: boolean, artifactRoot?: string, releaseVersion?: string, generatedInputRoot?: string, validateGraph?: (graph: string[]) => void }} options
 */
export function packSdkDependencies({
  outputRoot = typescriptRoot,
  rootPackages = [
    "@tokedex/engine",
    "@tokedex/gateway-http",
    "@tokedex/ports",
    "@tokedex/provider-runtime-assets",
  ],
  reuseBuilt: configuredReuseBuilt,
  artifactRoot: configuredOutput,
  releaseVersion,
  generatedInputRoot: configuredGeneratedInput,
  validateGraph,
} = {}) {
  const workerRoot = outputRoot;
  const arguments_ = configuredReuseBuilt === undefined ? process.argv.slice(2) : [];
  const inputOption = arguments_.length === 3 && arguments_[0] === "--reuse-built" && arguments_[1] === "--generated-input-root";
  if (
    (arguments_.length > 1 && !inputOption) ||
    (arguments_.length === 1 && arguments_[0] !== "--reuse-built")
  ) {
    throw new Error("usage: pack-sdk-dependencies.mjs [--reuse-built]");
  }
  const reuseBuilt = configuredReuseBuilt ?? arguments_[0] === "--reuse-built";
  const generatedInputRoot = configuredGeneratedInput ?? (inputOption ? arguments_[2] : undefined);
  const configuredArtifactRoot = configuredOutput ?? process.env.TOKEDEX_SDK_PACK_ARTIFACT_ROOT;
  if (generatedInputRoot !== undefined && (!reuseBuilt || !path.isAbsolute(generatedInputRoot) || configuredArtifactRoot === undefined)) {
    throw new Error("generatedInputRoot requires an absolute input, reuseBuilt, and a new external artifact root");
  }
  if (
    configuredArtifactRoot !== undefined &&
    !path.isAbsolute(configuredArtifactRoot)
  ) {
    throw new Error(
      "TOKEDEX_SDK_PACK_ARTIFACT_ROOT must be an absolute path",
    );
  }
  const usesExternalArtifactRoot = configuredArtifactRoot !== undefined;
  const artifactRoot =
    configuredArtifactRoot ?? path.join(workerRoot, ".local", "sdk-packages");
  const stagingRoot = usesExternalArtifactRoot
    ? `${artifactRoot}.staging`
    : path.join(workerRoot, ".local", "sdk-pack-staging");
  const packageRoots = [
    path.join(typescriptRoot, "packages"),
    path.join(typescriptRoot, "packages", "providers"),
  ];
  /** @param {string} name @returns {WorkspacePackage} */
  function requireWorkspacePackage(name) {
    const item = packages.get(name);
    if (item === undefined)
      throw new Error(`workspace package ${name} is missing`);
    return item;
  }

  /** @param {string} command @param {string[]} args @param {string} cwd */
  function run(command, args, cwd = typescriptRoot) {
    const result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        NPM_CONFIG_CACHE: path.join(workerRoot, ".local", "npm-cache"),
      },
      stdio: "pipe",
    });
    if (result.status !== 0) {
      process.stderr.write(result.stdout);
      process.stderr.write(result.stderr);
      throw new Error(`${command} ${args.join(" ")} failed`);
    }
    if (result.stdout.length > 0) process.stdout.write(result.stdout);
  }

  /** @returns {Map<string, WorkspacePackage>} */
  function workspacePackages() {
    const packages = new Map();
    for (const parent of packageRoots) {
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = path.join(parent, entry.name);
        const manifestPath = path.join(directory, "package.json");
        if (!fs.existsSync(manifestPath)) continue;
        const manifest = /** @type {RuntimeManifest} */ (
          JSON.parse(fs.readFileSync(manifestPath, "utf8"))
        );
        // Test-only workspace projects are intentionally private/unversioned and
        // cannot be part of a runtime package graph.
        if (
          typeof manifest.name !== "string" ||
          typeof manifest.version !== "string"
        ) {
          continue;
        }
        packages.set(manifest.name, { directory, manifest });
      }
    }
    return packages;
  }

  /** @param {Map<string, WorkspacePackage>} packages @param {string} root */
  function runtimeGraph(packages, root) {
    /** @type {string[]} */
    const ordered = [];
    const visiting = new Set();
    const visited = new Set();
    /** @param {string} name */
    const visit = (name) => {
      if (visited.has(name)) return;
      if (visiting.has(name))
        throw new Error(`workspace dependency cycle at ${name}`);
      const item = packages.get(name);
      if (item === undefined)
        throw new Error(`workspace package ${name} is missing`);
      visiting.add(name);
      for (const field of /** @type {RuntimeDependencyField[]} */ ([
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
      ])) {
        for (const [dependency, specifier] of Object.entries(
          item.manifest[field] ?? {},
        )) {
          if (
            typeof specifier === "string" &&
            specifier.startsWith("workspace:")
          ) {
            visit(dependency);
          }
        }
      }
      visiting.delete(name);
      visited.add(name);
      ordered.push(name);
    };
    visit(root);
    return ordered;
  }

  /** @param {string} name @param {string} version */
  function tarballName(name, version) {
    return `${name.replace(/^@/, "").replaceAll("/", "-")}-${version}.tgz`;
  }

  /** @param {string} name */
  function publishedPackageName(name) {
    return releaseVersion !== undefined && name === "tokedex" ? "@tokedex/sdk" : name;
  }

  /** @param {string} filename */
  function sha256(filename) {
    return createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
  }

  const lineage = path.join("generated", "predecessors.v1.json");
  /** @param {WorkspacePackage} item */
  function hasSyntheticLineage(item) {
    return generatedInputRoot !== undefined && item.manifest.name === "@tokedex/provider-runtime-assets";
  }

  /** @param {WorkspacePackage} item */
  function sourceSha256(item) {
    const hash = createHash("sha256");
    /** @param {string} target @param {string} relative */
    const add = (target, relative) => {
      if (relative === lineage && generatedInputRoot !== undefined && hasSyntheticLineage(item)) {
        target = path.join(generatedInputRoot, "predecessors.v1.json");
      }
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(target).sort()) {
          add(path.join(target, entry), path.join(relative, entry));
        }
        return;
      }
      if (!stat.isFile()) throw new Error(`unsupported source entry ${target}`);
      if (/\.test(?:-d)?\.ts$/.test(relative)) return;
      hash.update(relative.replaceAll(path.sep, "/"));
      hash.update("\0");
      hash.update(fs.readFileSync(target));
      hash.update("\0");
    };
    const entries = new Set(["package.json", "tsconfig.json", "src"]);
    for (const entry of item.manifest.files ?? []) {
      // dist is derived from src; every other packed path is source authority.
      if (entry !== "dist") entries.add(entry);
    }
    for (const entry of entries) {
      const target = path.join(item.directory, entry);
      if (fs.existsSync(target)) add(target, entry);
    }
    return hash.digest("hex");
  }

  /** @param {string} filename */
  function normalizeTarball(filename) {
    // npm fixes tar metadata, but its gzip stream inherits the host zlib
    // implementation. A level-zero stream has a stable stored-block layout;
    // normalize gzip's host-specific OS byte as well.
    /** @type {import("node:zlib").ZlibOptions & { mtime: number }} */
    const gzipOptions = {
      level: 0,
      mtime: 0,
    };
    const archive = gzipSync(
      gunzipSync(fs.readFileSync(filename)),
      gzipOptions,
    );
    archive[9] = 0xff;
    fs.writeFileSync(filename, archive, { mode: 0o600 });
  }

  /** @param {WorkspacePackage} item @param {Map<string, WorkspacePackage>} packages */
  function publishedManifest(item, packages) {
    const manifest = structuredClone(item.manifest);
    for (const field of /** @type {RuntimeDependencyField[]} */ ([
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
    ])) {
      const dependencies = manifest[field];
      if (dependencies === undefined) continue;
      for (const [name, specifier] of Object.entries(dependencies)) {
        if (
          typeof specifier !== "string" ||
          !specifier.startsWith("workspace:")
        ) {
          continue;
        }
        const dependency = packages.get(name);
        if (dependency === undefined) {
          throw new Error(`${item.manifest.name} references missing ${name}`);
        }
        dependencies[name] = releaseVersion ?? dependency.manifest.version;
      }
    }
    delete manifest.devDependencies;
    delete manifest.publishConfig;
    delete manifest.scripts;
    if (releaseVersion !== undefined) {
      manifest.version = releaseVersion;
      manifest.name = publishedPackageName(manifest.name);
      const sdk = requireWorkspacePackage("tokedex").manifest;
      if (!sdk.repository || typeof sdk.repository.url !== "string" || !sdk.repository.url.trim()) {
        throw new Error("tokedex must declare a repository URL for npm release packages");
      }
      manifest.repository = {
        ...sdk.repository,
        directory: `typescript/${path.relative(typescriptRoot, item.directory).replaceAll(path.sep, "/")}`,
      };
      manifest.bugs = sdk.bugs;
    }
    return manifest;
  }

  /** @param {string} directory */
  function normalizeStagedModes(directory) {
    fs.chmodSync(directory, 0o755);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        normalizeStagedModes(target);
        continue;
      }
      if (entry.isFile()) {
        fs.chmodSync(target, 0o644);
        continue;
      }
      throw new Error(`unsupported package entry ${target}`);
    }
  }

  /** @param {WorkspacePackage} item @param {string} directory */
  function prepareReleaseFiles(item, directory) {
    if (releaseVersion === undefined) return;
    /** @param {string} content */
    const stampVersion = (content) => {
      const declaration = /(\bPACKAGE_VERSION(?:\s*:\s*string)?\s*=\s*)(["'])[^"']+\2/u;
      if (!declaration.test(content)) {
        throw new Error(`${item.manifest.name} has no runtime package version to stamp`);
      }
      return content.replace(declaration, `$1${JSON.stringify(releaseVersion)}`);
    };
    const versionModule = path.join(directory, "dist", "internal", "package-version.js");
    if (fs.existsSync(versionModule)) {
      fs.writeFileSync(versionModule, stampVersion(fs.readFileSync(versionModule, "utf8")));
    }
    const sourceDirectories = new Set();
    const copiedSources = new Set();
    /** @param {string} current */
    const copyMappedSources = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const target = path.join(current, entry.name);
        if (entry.isDirectory()) {
          copyMappedSources(target);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".map")) continue;
        const sourceMap = JSON.parse(fs.readFileSync(target, "utf8"));
        const originalDirectory = path.join(item.directory, path.relative(directory, current));
        for (const source of sourceMap.sources) {
          const filename = path.resolve(originalDirectory, sourceMap.sourceRoot ?? "", source);
          const relative = path.relative(item.directory, filename);
          if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            throw new Error(`${item.manifest.name} source map references a file outside its package: ${source}`);
          }
          if (copiedSources.has(relative)) continue;
          const content = fs.readFileSync(filename, "utf8");
          const destination = path.join(directory, relative);
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          fs.writeFileSync(destination, relative === path.join("src", "internal", "package-version.ts")
            ? stampVersion(content)
            : content);
          sourceDirectories.add(relative.split(path.sep)[0]);
          copiedSources.add(relative);
        }
      }
    };
    copyMappedSources(directory);
    const manifestPath = path.join(directory, "package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.files = [...new Set([...(manifest.files ?? []), ...sourceDirectories])];
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  /** @param {WorkspacePackage} item @param {Map<string, WorkspacePackage>} packages */
  function stagePackage(item, packages) {
    const directory = path.join(
      stagingRoot,
      item.manifest.name.replace(/^@/, "").replaceAll("/", "-"),
    );
    fs.rmSync(directory, { force: true, recursive: true });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(directory, "package.json"),
      `${JSON.stringify(publishedManifest(item, packages), null, 2)}\n`,
    );
    for (const entry of item.manifest.files ?? []) {
      const source = path.join(item.directory, entry);
      if (!fs.existsSync(source)) {
        throw new Error(
          `${item.manifest.name} package file ${entry} is missing`,
        );
      }
      if (entry === "generated" && generatedInputRoot !== undefined && hasSyntheticLineage(item)) {
        fs.cpSync(source, path.join(directory, entry), {
          recursive: true,
          filter: (filename) => filename !== path.join(item.directory, lineage),
        });
        fs.copyFileSync(path.join(generatedInputRoot, "predecessors.v1.json"), path.join(directory, lineage));
      } else {
        fs.cpSync(source, path.join(directory, entry), { recursive: true });
      }
    }
    for (const filename of ["LICENSE", "README.md"]) {
      let source = path.join(item.directory, filename);
      if (releaseVersion !== undefined && filename === "LICENSE" && !fs.existsSync(source)) {
        source = path.join(typescriptRoot, "..", "LICENSE");
      }
      if (fs.existsSync(source))
        fs.copyFileSync(source, path.join(directory, filename));
    }
    prepareReleaseFiles(item, directory);
    // TypeScript's native compiler inherits the host filesystem's creation
    // mode. Normalize package inputs before `npm pack` so the frozen tarball
    // integrity is identical on macOS and Linux.
    normalizeStagedModes(directory);
    return directory;
  }

  /** @param {RuntimeManifest} manifest */
  function declaredBuiltEntrypoints(manifest) {
    const entrypoints = new Set();
    /** @param {unknown} value */
    const collect = (value) => {
      if (typeof value === "string") {
        if (value.startsWith("./dist/")) entrypoints.add(value.slice(2));
        return;
      }
      if (value !== null && typeof value === "object") {
        for (const nested of Object.values(value)) collect(nested);
      }
    };
    collect(manifest.main);
    collect(manifest.exports);
    return [...entrypoints];
  }

  /** @param {WorkspacePackage} item */
  function assertBuiltEntrypoints(item) {
    const entrypoints = declaredBuiltEntrypoints(item.manifest);
    if (entrypoints.length === 0) {
      throw new Error(`${item.manifest.name} has no declared dist entrypoint`);
    }
    for (const entrypoint of entrypoints) {
      if (!fs.existsSync(path.join(item.directory, entrypoint))) {
        throw new Error(
          `${item.manifest.name} is missing built entrypoint ${entrypoint}`,
        );
      }
    }
  }

  /** @param {string} target */
  function existsIncludingDanglingSymlink(target) {
    try {
      fs.lstatSync(target);
      return true;
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        /** @type {{code?: unknown}} */ (error).code === "ENOENT"
      )
        return false;
      throw error;
    }
  }

  const packages = workspacePackages();
  const graph = [
    ...new Set(rootPackages.flatMap((root) => runtimeGraph(packages, root))),
  ];

  validateGraph?.(graph);

  if (reuseBuilt) {
    // `--reuse-built` is an isolation mode, not a freshness claim: callers must
    // run `pnpm build:refs` for their intended source before invoking it.
    for (const name of graph)
      assertBuiltEntrypoints(requireWorkspacePackage(name));
  } else {
    for (const name of graph) {
      const item = requireWorkspacePackage(name);
      fs.rmSync(path.join(item.directory, "dist"), {
        force: true,
        recursive: true,
      });
      fs.rmSync(path.join(item.directory, "tsconfig.tsbuildinfo"), {
        force: true,
      });
    }
    run("corepack", ["pnpm", "build:refs"]);
  }
  if (usesExternalArtifactRoot) {
    // Caller-provided paths are never cleanup targets. Both paths must be new,
    // including no existing symlink, before this process owns them.
    for (const directory of [artifactRoot, stagingRoot]) {
      if (existsIncludingDanglingSymlink(directory)) {
        throw new Error(
          `TOKEDEX_SDK_PACK_ARTIFACT_ROOT must name a new directory: ${directory}`,
        );
      }
    }
    fs.mkdirSync(artifactRoot, { recursive: false, mode: 0o700 });
    fs.mkdirSync(stagingRoot, { recursive: false, mode: 0o700 });
  } else {
    for (const directory of [artifactRoot, stagingRoot]) {
      fs.rmSync(directory, { force: true, recursive: true });
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
  }

  /** @param {string[]} names @param {string} destination */
  function packSet(names, destination) {
    const artifacts = [];
    for (const name of names) {
      const item = requireWorkspacePackage(name);
      const staged = stagePackage(item, packages);
      run("corepack", [
        "pnpm",
        "--dir",
        staged,
        "pack",
        "--pack-destination",
        destination,
      ]);
      const version = releaseVersion ?? item.manifest.version;
      const publishedName = publishedPackageName(name);
      const filename = tarballName(publishedName, version);
      const absolute = path.join(destination, filename);
      if (!fs.existsSync(absolute)) {
        throw new Error(`${name} did not produce ${filename}`);
      }
      normalizeTarball(absolute);
      artifacts.push({
        name: publishedName,
        version,
        file: filename,
        sha256: sha256(absolute),
        sourceSha256: sourceSha256(item),
      });
    }
    return artifacts;
  }

  const artifacts = packSet(graph, artifactRoot);
  const roots = rootPackages.map(publishedPackageName);

  fs.rmSync(stagingRoot, { force: true, recursive: true });

  fs.writeFileSync(
    path.join(artifactRoot, "manifest.json"),
    `${JSON.stringify(
      {
        schema: "tokedex.sdk-package-set/v1",
        roots,
        packages: artifacts,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  process.stdout.write(
    `${JSON.stringify({
      packed: true,
      reuseBuilt,
      packages: artifacts.length,
      roots,
    })}\n`,
  );
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  packSdkDependencies();
}

// Installs every agent client in clients/pins.json at its pinned version: npm
// packages globally, Python ones as uv tools, and a released binary
// downloaded and checked against its pinned SHA-256. uv tools and binaries
// land in --bin-dir, which the caller puts on PATH.
//
//   node clients/install-pins.ts --bin-dir <dir> [--npm <client>=<version>]
//
// --npm installs one npm client at another version than its pin's.
//
// CI runs it on a throwaway runner. Run it locally only inside a container:
// it installs global npm packages.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { arch } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";

import { readClientPins } from "./pins.ts";
import type { ClientPin } from "./types.ts";

const ARCHITECTURES: Readonly<Record<string, string>> = {
  x64: "x86_64",
  arm64: "aarch64",
};

const binIndex = process.argv.indexOf("--bin-dir");
const binArgument = binIndex < 0 ? undefined : process.argv[binIndex + 1];
if (binArgument === undefined)
  throw new Error("usage: node clients/install-pins.ts --bin-dir <dir>");
const binDir = resolve(binArgument);
await mkdir(binDir, { recursive: true });

const clients = await readClientPins();
const npmIndex = process.argv.indexOf("--npm");
if (npmIndex >= 0) {
  const [client = "", version] = process.argv[npmIndex + 1]?.split("=") ?? [];
  const pin = clients[client];
  if (pin?.source !== "npm" || version === undefined)
    throw new Error("--npm takes <client>=<version> of an npm client");
  clients[client] = { ...pin, version };
}
const pins = Object.values(clients);
const run = (command: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  execFileSync(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
const from = (source: ClientPin["source"]) =>
  pins.filter((pin) => pin.source === source);

run("npm", [
  "install",
  "--global",
  "--prefer-offline",
  "--no-audit",
  "--no-fund",
  ...from("npm").map((pin) => `${pin.package}@${pin.version}`),
]);

for (const pin of from("pypi")) {
  run(
    "uv",
    [
      "tool",
      "install",
      "--force",
      "--python",
      "3.12",
      `${pin.package}==${pin.version}`,
    ],
    { UV_TOOL_BIN_DIR: binDir },
  );
}

for (const pin of from("binary")) {
  const platform = ARCHITECTURES[arch()];
  const expected = platform === undefined ? undefined : pin.sha256?.[platform];
  if (
    process.platform !== "linux" ||
    platform === undefined ||
    expected === undefined ||
    pin.url === undefined
  )
    throw new Error(
      `${pin.bin} ${pin.version} has no pinned Linux build for ${arch()}`,
    );
  const url = pin.url
    .replaceAll("{version}", pin.version)
    .replaceAll("{arch}", platform);
  const response = await fetch(url);
  if (!response.ok || response.body === null)
    throw new Error(`${url}: HTTP ${String(response.status)}`);
  const target = join(binDir, pin.bin);
  const partial = `${target}.partial`;
  const hash = createHash("sha256");
  const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
  body.on("data", (chunk: Buffer) => hash.update(chunk));
  await pipeline(body, createWriteStream(partial));
  const actual = hash.digest("hex");
  if (actual !== expected) {
    await rm(partial, { force: true });
    throw new Error(`${url}: SHA-256 ${actual}, pinned ${expected}`);
  }
  await chmod(partial, 0o755);
  await rename(partial, target);
}

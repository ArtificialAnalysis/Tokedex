import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export function inContainerModuleV2(name: string): URL {
  return new URL(`../in-container/${name}.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url);
}

/**
 * One ES module that runs `main(input)` from a module importing only `node:`
 * built-ins. The input travels in the source, so it never reaches an argv.
 */
export async function bundleInContainerModuleV2(module: URL, input: unknown): Promise<string> {
  const path = fileURLToPath(module);
  const result = await build({
    stdin: {
      contents: `import { main } from ${JSON.stringify(path)};\nawait main(${JSON.stringify(input)});\n`,
      resolveDir: dirname(path),
      loader: "ts",
      sourcefile: "in-container-entry.ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    write: false,
    logLevel: "silent",
  });
  return result.outputFiles[0]!.text;
}

/** Runs the bundled module in a container with its source on stdin. */
export async function runInContainerModuleV2(input: Readonly<{
  container: string;
  module: URL;
  input: unknown;
  signal?: AbortSignal;
  user?: string;
  dockerCommand: (args: readonly string[], input?: string, signal?: AbortSignal) => Promise<string>;
}>): Promise<string> {
  return input.dockerCommand(
    ["exec", "-i", "--env", "NODE_OPTIONS=", ...(input.user === undefined ? [] : ["--user", input.user]), input.container, "node", "--input-type=module", "-"],
    await bundleInContainerModuleV2(input.module, input.input),
    input.signal,
  );
}

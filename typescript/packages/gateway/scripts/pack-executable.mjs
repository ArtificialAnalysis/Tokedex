import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runPnpm } from './run-pnpm.mjs';

// Tagged releases use the same clean build:refs prerequisite as the CLI and SDK.
// The dashboard export is separate. Its build checks both input and output fingerprints.
export async function prepareExecutable(root, manifest, run = runPnpm) {
  const entries = new Set([manifest.main, manifest.bin['tokedex-gateway'], ...Object.values(manifest.exports).map((entry) => entry.import)]);
  for (const entry of entries) {
    const file = await stat(join(root, entry)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!file?.isFile()) throw new Error(`Missing gateway entrypoint ${entry}. Run pnpm build:refs before preparing a release.`);
  }
  await run(['--filter', '@tokedex/gateway-dashboard', 'build'], root);
}

/** Publish the staged executable only, without the local artifact's embedding API. */
export async function packExecutable(staging, source, version, destination) {
  const { main, exports, files, ...manifest } = source;
  const executable = {
    ...manifest, version, exports: {},
    files: ['dist/cli.js', 'dist/assets', 'dist/release.json', ...files.filter((name) => name !== 'dist')],
  };
  await writeFile(join(staging, 'dist', 'release.json'), `${JSON.stringify({ version })}\n`);
  await writeFile(join(staging, 'package.json'), `${JSON.stringify(executable, null, 2)}\n`);
  await runPnpm(['pack', '--pack-destination', destination], staging);
}

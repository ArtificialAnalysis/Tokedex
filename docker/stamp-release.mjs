// Records which release this image build is (`--build-arg TOKEDEX_RELEASE=X.Y.Z`)
// where the gateway reads it. A build without one writes nothing, and the
// gateway reports `source`. It runs after the bundle, which empties dist, and
// checks the version with the gateway's own source module.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const gateway = fileURLToPath(new URL('../typescript/packages/gateway', import.meta.url));
const { RELEASE_STAMP, isReleaseVersion } = await import(join(gateway, 'src/status/release-version.ts'));
const version = process.argv[2] ?? '';
if (version !== '') {
  if (!isReleaseVersion(version)) {
    console.error(`TOKEDEX_RELEASE must be a release version without the v, such as 0.4.1; got ${JSON.stringify(version)}`);
    process.exit(1);
  }
  writeFileSync(join(gateway, RELEASE_STAMP), `${JSON.stringify({ version })}\n`);
}

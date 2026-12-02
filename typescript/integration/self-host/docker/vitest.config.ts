// The production image verifier's own tests: docker/verify-compiled-gateway-image.ts
// and the modules it runs inside the container (docker/in-container/), checked
// with fake containers and a fake `docker`, so they need no image. A project of
// its own so `pnpm exec vitest run --project self-host:docker` from typescript/
// runs exactly these. The image checks themselves are in ../image.
//
// The tests live here, not beside docker/, because a file under docker/ cannot
// resolve `vitest`: only typescript/ has a node_modules.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineTestProject } from '../../../vitest.shared.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

// A project found through the root config's `projects` glob is rooted at this
// file's directory, so `dir` and `include` are relative to it.
export default defineTestProject('self-host:docker', HERE, ['*.test.ts'], { test: { dir: HERE } });

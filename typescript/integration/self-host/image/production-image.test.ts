// The production gateway image, built from this checkout's Dockerfile: its
// entrypoint boots as UID/GID 1000 on a root-owned 2775 bind mount, serves the
// catalogue-selected native smoke cases through the offline preload, keeps its
// secret files private and reuses persisted state, all without network.
// docker/verify-compiled-gateway-image.ts holds the checks; the release
// workflow runs the same checks on the image it publishes.
import { it } from 'vitest';

import { verifyCompiledGatewayImage } from '../../../../docker/verify-compiled-gateway-image.ts';

it('the production entrypoint passes the catalogue-selected image smoke without network', async () => {
  await verifyCompiledGatewayImage();
});

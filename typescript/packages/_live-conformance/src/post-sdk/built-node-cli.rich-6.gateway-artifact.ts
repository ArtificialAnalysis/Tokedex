// One part of the built Node CLI's rich transcripts: this file's name picks
// its share of the representatives (see gateway-artifact-parts.ts).
import { artifactCellTest } from './artifact-cell-test.js';
import { PUBLIC_RICH_REPRESENTATIVES_V2, verifyBuiltNodeRichTranscriptV2 } from './built-node-cli-artifact.js';
import { gatewayArtifactPartEntries, gatewayArtifactPartOf } from './gateway-artifact-parts.js';

for (const cell of gatewayArtifactPartEntries(PUBLIC_RICH_REPRESENTATIVES_V2, gatewayArtifactPartOf(import.meta.url), (entry) => entry.id)) {
  artifactCellTest(`built Node CLI verifies ${cell.id} across three public turns`, () => verifyBuiltNodeRichTranscriptV2(cell));
}

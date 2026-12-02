import { readFileSync } from 'node:fs';
import { createUpstreamCapabilityAuthority } from '@tokedex/provider-configuration';
import { validateCatalogueFile } from '@tokedex/provider-configuration/catalogue-file';
import { serializeDirectProviderAPIs } from './compiler.js';
import { projectDirectProviderAPIsSource } from './projection.js';

const catalogue = validateCatalogueFile(JSON.parse(readFileSync(
  new URL('../../../catalogue/fixtures/expected/compiled.golden.v1.json', import.meta.url), 'utf8',
)));
const expected = serializeDirectProviderAPIs(projectDirectProviderAPIsSource(
  catalogue.compiled,
  createUpstreamCapabilityAuthority(catalogue.registries.behaviorContract, { adapterRegistry: catalogue.registries.adapter }),
));
const bytes = readFileSync(process.argv[2] ?? new URL('../generated/provider-runtime.v1.json', import.meta.url), 'utf8');
if (bytes !== expected) {
  throw new Error('provider runtime configuration is stale; regenerate from the reviewed catalogue fixture');
}

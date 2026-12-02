import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Build and CI must reject invalid semantics before a Worker trusts the
// installed compiled authority without repeating the offline rebuild.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const option = (flag) => {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const productionCatalogue = resolve(packageRoot, '../../catalogue/production/expected/compiled.v1.json');
const installedGenerated = resolve(packageRoot, 'generated');
const cataloguePath = resolve(option('--catalogue') ?? productionCatalogue);
const generatedRoot = resolve(option('--generated') ?? installedGenerated);
// Installed router authority is reviewed beside the production catalogue; another
// catalogue ships none unless the caller names the authority to project with it.
const routerAuthorityPath = option('--router-authority')
  ?? (cataloguePath === productionCatalogue ? resolve(dirname(productionCatalogue), '../router-authority.v1.json') : undefined);
const routerAuthority = routerAuthorityPath === undefined ? null : JSON.parse(readFileSync(resolve(routerAuthorityPath), 'utf8'));
const predecessors = JSON.parse(readFileSync(resolve(option('--predecessors') ?? resolve(packageRoot, '../../catalogue/production/supported-predecessors.v1.json')), 'utf8'));

const fail = (message) => {
  throw new Error(`${message}: ${cataloguePath}`);
};
if (!existsSync(cataloguePath)) fail('missing reviewed catalogue');
let file;
try {
  file = JSON.parse(readFileSync(cataloguePath, 'utf8'));
} catch (error) {
  throw new Error(`cannot read reviewed catalogue ${cataloguePath}: ${error.message}; resolve the conflict or regenerate the reviewed catalogue`, { cause: error });
}
if (file?.schemaVersion !== 'compiled-catalogue.v1') fail('reviewed catalogue is not a compiled-catalogue.v1 file');
if (Object.hasOwn(file, 'generation')) fail('reviewed catalogue carries a generation ledger');

const section = (value, name) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`reviewed catalogue lacks the ${name} section`);
  return value;
};
const compiled = section(file.compiled, 'compiled');
const registries = section(file.registries, 'registries');
const authoring = section(file.authoring, 'authoring');
const catalogue = section(authoring.catalogue, 'authoring.catalogue');
const tenant = section(authoring.tenantConfiguration, 'authoring.tenantConfiguration');
const inputs = section(compiled.revisionInputs, 'compiled.revisionInputs');
const links = [
  [inputs.catalogueDigest, catalogue.contentDigest, 'catalogue'],
  [inputs.tenantConfigurationDigest, tenant.contentDigest, 'tenant configuration'],
  [inputs.adapterRegistryDigest, section(registries.adapter, 'registries.adapter').contentDigest, 'adapter registry'],
  [inputs.behaviorContractRegistry?.contentDigest, section(registries.behaviorContract, 'registries.behaviorContract').contentDigest, 'behavior contract registry'],
  [inputs.projectionContractRegistryDigest, section(registries.projectionContract, 'registries.projectionContract').contentDigest, 'projection contract registry'],
  [inputs.routingStrategyRegistryDigest, section(registries.routingStrategy, 'registries.routingStrategy').contentDigest, 'routing strategy registry'],
];
if (inputs.modelGroupStrategyRegistryDigest !== undefined || registries.modelGroupStrategy !== undefined) {
  links.push([inputs.modelGroupStrategyRegistryDigest, section(registries.modelGroupStrategy, 'registries.modelGroupStrategy').contentDigest, 'ModelGroup strategy registry']);
}
for (const [named, actual, what] of links) {
  if (typeof named !== 'string' || named !== actual) fail(`reviewed catalogue names a different ${what} than it carries`);
}
if (file.modelMetadata !== undefined) {
  const metadata = section(file.modelMetadata, 'modelMetadata').revisionInputs ?? {};
  if (metadata.projectionDigest !== catalogue.revisionInputs?.selectorDigest) {
    fail('model metadata was projected with a different projection contract than the catalogue');
  }
}

// Splitting also runs at postinstall, before any dist exists. Builds and
// packing invoke this validation mode after compiling the references.
let workerArtifact;
if (process.argv.includes('--validate')) {
  const { validateCatalogueFile } = await import('@tokedex/provider-configuration/catalogue-file');
  const { assertCompiledConfigurationCurrent } = await import('@tokedex/provider-configuration/compiler');
  const contents = validateCatalogueFile(file);
  assertCompiledConfigurationCurrent(contents.compiled, {
    catalogue: contents.catalogue,
    tenantConfiguration: contents.tenantConfiguration,
    adapterRegistry: contents.registries.adapter,
    behaviorContractRegistry: contents.registries.behaviorContract,
    projectionContractRegistry: contents.registries.projectionContract,
    routingStrategyRegistry: contents.registries.routingStrategy,
    modelGroupStrategyRegistry: contents.registries.modelGroupStrategy,
    modelMetadata: contents.modelMetadata,
  });
  const { contentDigest } = await import('@tokedex/provider-configuration/artifact-digests');
  if (routerAuthority !== null) {
    const { assertArtifactDigest } = await import('@tokedex/provider-configuration/artifact-digests');
    assertArtifactDigest('installed-router-authority.v1', routerAuthority);
    assertArtifactDigest('router-selection-facts.v1', routerAuthority.facts);
    const links = routerAuthority.facts.revisionInputs;
    if (links.catalogueRevision !== contents.catalogue.revision || links.configurationContentDigest !== compiled.contentDigest
      || links.modelMetadataContentDigest !== contents.modelMetadata?.contentDigest) fail('installed router authority does not match catalogue');
  }
  const target = contentDigest('admin-configuration.v1/authoring', {
    schemaVersion: 'compiled-gateway-authoring.v1', ...authoring,
    adapterRegistry: registries.adapter, behaviorContractRegistry: registries.behaviorContract,
    projectionContractRegistry: registries.projectionContract, routingStrategyRegistry: registries.routingStrategy,
    ...(registries.modelGroupStrategy === undefined ? {} : { modelGroupStrategyRegistry: registries.modelGroupStrategy }),
    ...(file.modelMetadata === undefined ? {} : { modelMetadata: file.modelMetadata }),
  });
  if (predecessors.schemaVersion !== 'catalogue-predecessors.v1' || predecessors.target !== target) {
    fail('supported predecessor target does not match installed authoring; regenerate the reviewed catalogue and its supported predecessors together');
  }
  const { buildValidatedWorkerArtifact } = await import('../dist/build-worker-artifact.js');
  workerArtifact = buildValidatedWorkerArtifact(contents);
}

const halves = {
  ...(routerAuthority === null ? {} : { 'router-authority.v1.json': routerAuthority }),
  'predecessors.v1.json': predecessors,
  'runtime.v1.json': {
    schemaVersion: 'compiled-catalogue-runtime.v1',
    compiled,
    registries,
    ...(file.modelMetadata === undefined ? {} : { modelMetadata: file.modelMetadata }),
  },
  'authoring.v1.json': { schemaVersion: 'compiled-catalogue-authoring.v1', ...authoring },
  // Only --validate creates a usable Worker artifact; release checks reject
  // the postinstall placeholder.
  'worker.v1.json': workerArtifact ?? (existsSync(resolve(generatedRoot, 'worker.v1.json'))
    ? JSON.parse(readFileSync(resolve(generatedRoot, 'worker.v1.json'), 'utf8')) : {}),
};
const outputs = Object.fromEntries(Object.entries(halves).map(([name, value]) => [name, `${JSON.stringify(value, null, 2)}\n`]));
// The postbuild index must not be a TypeScript input: it is first materialized
// after compilation. Its opaque declaration is stable even on a fresh build.
outputs['worker.v1.d.json.ts'] = 'declare const artifact: unknown;\nexport default artifact;\n';

// Unchanged files keep their mtimes so `tsc -b` still sees the package as up to date.
mkdirSync(generatedRoot, { recursive: true, mode: 0o755 });
for (const entry of readdirSync(generatedRoot)) {
  if (!Object.hasOwn(outputs, entry)) rmSync(resolve(generatedRoot, entry), { force: true, recursive: true });
}
for (const [filename, bytes] of Object.entries(outputs)) {
  const destination = resolve(generatedRoot, filename);
  if (!existsSync(destination) || readFileSync(destination, 'utf8') !== bytes) writeFileSync(destination, bytes);
}

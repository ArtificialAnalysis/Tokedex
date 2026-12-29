import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Build and CI must reject invalid semantics before a host trusts the installed
// compiled authority without repeating the offline rebuild: the Worker restores
// the Worker artifact, and the Node entry takes the build-validated record for
// the bytes it names.
//
// TOKEDEX_AUTHORITY_VALIDATION chooses how much --validate checks:
// - full (the default, when unset): validate the catalogue, recompile it to
//   prove the compiled section current, build the Worker artifact and write
//   the build-validated record;
// - worker: the same without the recompile and the record, for a job that
//   loads the Worker while another job runs the full check on the same files;
// - none: the split alone, which builds no Worker artifact (a fresh checkout
//   keeps the placeholder), for a job that never loads the Worker while another
//   job runs the full check.
// Only full mode writes the record, so a Node process started from a lighter
// build validates the installed authority itself.
// Any other value is refused, so a typo can't weaken a build.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const option = (flag) => {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const productionCatalogue = resolve(packageRoot, '../../catalogue/production/expected/compiled.v1.json');
const installedGenerated = resolve(packageRoot, 'generated');
const cataloguePath = resolve(option('--catalogue') ?? productionCatalogue);
const generatedRoot = resolve(option('--generated') ?? installedGenerated);

// The build-validated record names the bytes it proved, not the validator,
// compiler and Group admission that proved them, and every Node start takes it
// in place of that work. So it may exist only as the output of the full
// validation that just ran over the code just built: every run withdraws an
// earlier record before it checks anything, and a run that fails, only splits
// or validates in a lighter mode leaves the placeholder.
const BUILD_VALIDATED_PLACEHOLDER = '{}\n';
const buildValidatedPath = resolve(generatedRoot, 'build-validated.v1.json');
if (existsSync(buildValidatedPath) && readFileSync(buildValidatedPath, 'utf8') !== BUILD_VALIDATED_PLACEHOLDER) {
  writeFileSync(buildValidatedPath, BUILD_VALIDATED_PLACEHOLDER);
}

const VALIDATION_MODES = ['full', 'worker', 'none'];
const validation = process.env.TOKEDEX_AUTHORITY_VALIDATION ?? 'full';
if (!VALIDATION_MODES.includes(validation)) {
  throw new Error(`TOKEDEX_AUTHORITY_VALIDATION must be one of ${VALIDATION_MODES.join(', ')}, or unset for full; got ${JSON.stringify(validation)}`);
}

// Installed router authority is generated beside the production catalogue; another
// catalogue ships none unless the caller names the authority to project with it.
const routerAuthorityPath = option('--router-authority')
  ?? (cataloguePath === productionCatalogue ? resolve(dirname(productionCatalogue), '../router-authority.v1.json') : undefined);
const predecessorsPath = resolve(option('--predecessors') ?? resolve(packageRoot, '../../catalogue/production/supported-predecessors.v1.json'));

// Tokedex ships its catalogue. The maintainers' repository generates it instead
// of committing it, and generation needs this workspace's dependencies, so there
// the first install (--install) says what to run next. Every build needs the files.
const fail = (message) => {
  throw new Error(`${message}: ${cataloguePath}`);
};
const missing = [cataloguePath, routerAuthorityPath, predecessorsPath].find((path) => path !== undefined && !existsSync(resolve(path)));
if (missing !== undefined) {
  const message = `missing reviewed catalogue: ${missing}\nTokedex ships this file. In the maintainers' repository, generate it from the repository root: node scripts/generated.mjs`;
  if (!process.argv.includes('--install')) throw new Error(message);
  process.stderr.write(`${message}\n`);
  process.exit(0);
}
const routerAuthority = routerAuthorityPath === undefined ? null : JSON.parse(readFileSync(resolve(routerAuthorityPath), 'utf8'));
const predecessors = JSON.parse(readFileSync(predecessorsPath, 'utf8'));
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
const validating = process.argv.includes('--validate');
let workerArtifact;
let buildValidated;
if (validating && validation !== 'none') {
  const { validateCatalogueFile } = await import('@tokedex/provider-configuration/catalogue-file');
  const contents = validateCatalogueFile(file);
  if (validation === 'full') {
    const { assertCompiledConfigurationCurrent } = await import('@tokedex/provider-configuration/compiler');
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
  }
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
  const { buildValidatedAuthority, buildValidatedWorkerArtifact } = await import('@tokedex/provider-runtime-assets/build-worker-artifact');
  workerArtifact = buildValidatedWorkerArtifact(contents, routerAuthority ?? undefined);
  if (validation === 'full') buildValidated = buildValidatedAuthority(contents, workerArtifact);
}

const existing = (filename) => existsSync(resolve(generatedRoot, filename)) ? JSON.parse(readFileSync(resolve(generatedRoot, filename), 'utf8')) : {};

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
  // Only --validate, in full or worker mode, creates a usable Worker artifact.
  // Any other run keeps the artifact already there, or writes the placeholder
  // when there is none; release checks reject the placeholder.
  'worker.v1.json': workerArtifact ?? existing('worker.v1.json'),
  'build-validated.v1.json': buildValidated ?? {},
};
// Compact, since every installed package carries these files.
const outputs = Object.fromEntries(Object.entries(halves).map(([name, value]) => [name, `${JSON.stringify(value)}\n`]));
// The postbuild outputs must not be TypeScript inputs: they are first materialized
// after compilation. Their opaque declarations are stable even on a fresh build.
outputs['worker.v1.d.json.ts'] = 'declare const artifact: unknown;\nexport default artifact;\n';
outputs['build-validated.v1.d.json.ts'] = 'declare const record: unknown;\nexport default record;\n';

// Unchanged files keep their mtimes so `tsc -b` still sees the package as up to date.
mkdirSync(generatedRoot, { recursive: true, mode: 0o755 });
for (const entry of readdirSync(generatedRoot)) {
  if (!Object.hasOwn(outputs, entry)) rmSync(resolve(generatedRoot, entry), { force: true, recursive: true });
}
for (const [filename, bytes] of Object.entries(outputs)) {
  const destination = resolve(generatedRoot, filename);
  if (!existsSync(destination) || readFileSync(destination, 'utf8') !== bytes) writeFileSync(destination, bytes);
}

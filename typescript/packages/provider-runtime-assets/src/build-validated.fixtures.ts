import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll } from 'vitest';

const execFileAsync = promisify(execFile);
const runtimeUrl = new URL('../generated/runtime.v1.json', import.meta.url).href;
const recordUrl = new URL('../generated/build-validated.v1.json', import.meta.url).href;
const buildUrl = new URL('../dist/build-worker-artifact.js', import.meta.url).href;
const digestsUrl = new URL('../../provider-configuration/dist/artifact-digests.js', import.meta.url).href;
const catalogueFileUrl = new URL('../../provider-configuration/dist/catalogue-file.js', import.meta.url).href;

let builtRecord: Promise<string> | undefined;
let scratch: string | undefined;
afterAll(() => { if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true }); });

/** The record a full build writes for the shipped runtime, made in a process of its own so no proof of it is kept where a test counts them. */
function builtRecordFile(): Promise<string> {
  return builtRecord ??= (async () => {
    scratch = mkdtempSync(join(tmpdir(), 'runtime-assets-build-validated-'));
    const file = join(scratch, 'build-validated.v1.json');
    await execFileAsync(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { readCatalogueRuntime } from ${JSON.stringify(catalogueFileUrl)};
      import { buildValidatedAuthority, buildValidatedWorkerArtifact } from ${JSON.stringify(buildUrl)};
      const shipped = readCatalogueRuntime(JSON.parse(readFileSync(new URL(${JSON.stringify(runtimeUrl)}), 'utf8')));
      writeFileSync(${JSON.stringify(file)}, JSON.stringify(buildValidatedAuthority(shipped, buildValidatedWorkerArtifact(shipped))));
    `], { timeout: 60_000 });
    return file;
  })();
}

/**
 * Module source for a child process that loads the installed authority as a
 * given build left it, whatever the build around the test wrote: with the
 * record a full build writes for the shipped runtime (`built`), or with the
 * placeholder a lighter build leaves. It imports `sealArtifact`, declares
 * `built`, `runtimeBytes`, `recordBytes` and `reseal`, runs `change`, which may
 * edit the runtime or the record, and serves both in place of the generated files.
 */
export async function installedAsBuilt(record: 'built' | 'placeholder', change = ''): Promise<string> {
  const built = await builtRecordFile();
  return `
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { sealArtifact } from ${JSON.stringify(digestsUrl)};
    import { encodeCompiledSection, hydrateCompiledSection } from ${JSON.stringify(catalogueFileUrl)};
    const runtimeBytes = JSON.parse(readFileSync(new URL(${JSON.stringify(runtimeUrl)}), 'utf8'));
    const built = JSON.parse(readFileSync(${JSON.stringify(built)}, 'utf8'));
    let recordBytes = ${record === 'built' ? 'structuredClone(built)' : '{}'};
    /** Replaces the compiled section with an honestly resealed edit of it. */
    const reseal = (edit) => {
      const { revision, contentDigest, ...body } = hydrateCompiledSection(runtimeBytes.compiled, runtimeBytes.registries);
      edit(body);
      runtimeBytes.compiled = encodeCompiledSection(sealArtifact('compiled-provider-configuration.v1', body), runtimeBytes.registries);
    };
    ${change}
    const sources = new Map([[${JSON.stringify(runtimeUrl)}, () => runtimeBytes], [${JSON.stringify(recordUrl)}, () => recordBytes]]);
    registerHooks({ load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      const source = sources.get(url);
      return source === undefined ? loaded : { ...loaded, source: JSON.stringify(source()) };
    } });
  `;
}

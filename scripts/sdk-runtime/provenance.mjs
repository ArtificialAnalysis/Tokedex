import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { repositoryRoot } from './authority.mjs';
import { promisify } from 'node:util';

export function pythonConsumerPath(environment = process.env) {
  return resolve(repositoryRoot, environment.TOKEDEX_SDK_PYTHON ?? 'python/.venv/bin/python');
}

const installations = new Map();
async function pythonInstallation(environment) {
  const executable = pythonConsumerPath(environment);
  if (!installations.has(executable)) {
    const output = await promisify(execFile)(executable, ['-I', '-c', 'import tokedex, importlib.metadata, json, pathlib; print(json.dumps({"root":str(pathlib.Path(tokedex.__file__).parent),"version":importlib.metadata.version("tokedex")}))'], { env: environment });
    installations.set(executable, JSON.parse(output.stdout));
    while (installations.size > 2) installations.delete(installations.keys().next().value);
  }
  return installations.get(executable);
}

async function sourceFiles(path) {
  const files = [];
  for (const entry of await readdir(path, {withFileTypes:true})) {
    if (['__pycache__','target','node_modules','.venv'].includes(entry.name)) continue;
    const full = join(path,entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(full));
    else if (/\.(?:rs|py|json|toml|lock|js|mjs)$/u.test(entry.name)) files.push(full);
  }
  return files.sort();
}
async function digestFiles(files, root = repositoryRoot) {
  const hash = createHash('sha256');
  for (const path of files) { hash.update(relative(root,path));hash.update('\0');hash.update(await readFile(path));hash.update('\0'); }
  return {sha256:hash.digest('hex'),files:files.length};
}

async function typescriptRuntimeFiles() {
  const packages = new Map();
  async function discover(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['node_modules', 'dist', 'src'].includes(entry.name)) continue;
      const path = join(directory, entry.name);
      let manifest;
      try { manifest = JSON.parse(await readFile(join(path, 'package.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (manifest?.name === 'tokedex' || manifest?.name?.startsWith('@tokedex/')) packages.set(manifest.name, { path, manifest });
      else await discover(path);
    }
  }
  await discover(join(repositoryRoot, 'typescript/packages'));
  const visited = new Set();
  const files = [join(repositoryRoot, 'typescript/pnpm-lock.yaml')];
  async function visit(name) {
    if (visited.has(name)) return;
    visited.add(name);
    const pkg = packages.get(name);
    if (pkg === undefined) throw new Error(`missing runtime workspace package ${name}`);
    files.push(join(pkg.path, 'package.json'), ...await sourceFiles(join(pkg.path, 'dist')));
    for (const dependency of Object.keys(pkg.manifest.dependencies ?? {})) {
      if (dependency.startsWith('@tokedex/')) await visit(dependency);
    }
  }
  await visit('tokedex');
  return files.sort();
}
/** Pin qualification to an immutable consumer while other Cargo commands rebuild their default. */
export function rustConsumerPath(environment = process.env) {
  return resolve(repositoryRoot, environment.TOKEDEX_SDK_RUST_CONSUMER ?? 'rust/target/debug/examples/sdk_consumer');
}

export function rustEngineConsumerPath(environment = process.env) {
  return resolve(repositoryRoot, environment.TOKEDEX_ENGINE_RUST_CONSUMER ?? 'rust/target/debug/examples/engine_consumer');
}

export async function packageProvenance(languages, environment = process.env, surface = 'sdk') {
  if (!['sdk', 'engine', 'mixed'].includes(surface)) throw new TypeError('unknown consumer surface');
  const result = {};
  if (languages.includes('python')) {
    const installation = await pythonInstallation(environment);
    result.python = { ...await digestFiles(await sourceFiles(installation.root), installation.root), buildInputs: await digestFiles([join(repositoryRoot,'python/pyproject.toml'),join(repositoryRoot,'python/uv.lock'),join(repositoryRoot,'python/hatch_build.py')]), version: installation.version };
  }
  if (languages.includes('rust')) {
    const sources = environment.TOKEDEX_SDK_RUST_PACKAGE_ROOT === undefined
      ? [...await sourceFiles(join(repositoryRoot,'rust/crates')),join(repositoryRoot,'rust/Cargo.toml'),join(repositoryRoot,'rust/Cargo.lock')]
      : await sourceFiles(resolve(environment.TOKEDEX_SDK_RUST_PACKAGE_ROOT));
    result.rust = { ...await digestFiles(sources, environment.TOKEDEX_SDK_RUST_PACKAGE_ROOT === undefined ? repositoryRoot : resolve(environment.TOKEDEX_SDK_RUST_PACKAGE_ROOT)), consumerSurface: surface, consumerBinarySha256: createHash('sha256').update(await readFile((surface === 'engine' ? rustEngineConsumerPath : rustConsumerPath)(environment))).digest('hex'), ...(surface === 'mixed' ? { engineConsumerBinarySha256: createHash('sha256').update(await readFile(rustEngineConsumerPath(environment))).digest('hex') } : {}) };
  }
  if (languages.includes('typescript')) result.typescript = await digestFiles(await typescriptRuntimeFiles());
  result.catalogue = await digestFiles(await sourceFiles(join(repositoryRoot,'typescript/catalogue/sdk-runtime')));
  return result;
}

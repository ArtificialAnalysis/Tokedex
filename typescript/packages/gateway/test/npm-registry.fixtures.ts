import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
interface Manifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

async function dependencyArchive(source: string): Promise<Buffer> {
  // pnpm can hard-link identical files, even .js and .ts in one package.
  // npm skips tar links on install, so give each file its own archive entry.
  const staging = await mkdtemp(join(tmpdir(), 'tokedex-dependency-'));
  try {
    await cp(source, join(staging, 'package'), {
      recursive: true, filter: (file) => basename(file) !== 'node_modules',
    });
    const archive = await run('tar', ['-czf', '-', '-C', staging, 'package'],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
    return archive.stdout;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// A loopback npm registry serving the actual CLI and gateway archives. Pack
// third-party dependencies from the locked installation, never from the network.
// No links back to pnpm or the workspace are available to the consumer.
export async function localRegistry(archives: string[], workspace: string) {
  const packages = new Map<string, Map<string, { manifest: Manifest; bytes: Buffer }>>();
  async function add(manifest: Manifest, from: string, bytes: Buffer): Promise<void> {
    const versions = packages.get(manifest.name) ?? new Map();
    packages.set(manifest.name, versions);
    versions.set(manifest.version, { manifest, bytes });
    const loader = createRequire(join(from, 'package.json'));
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
    for (const name of Object.keys(dependencies)) {
      assert.ok(!name.startsWith('@tokedex/'), 'no workspace dependency in the published runtime');
      const directory = loader.resolve.paths(name)?.map((path) => join(path, name))
        .find((path) => path.startsWith(workspace + '/') && existsSync(join(path, 'package.json')));
      if (!directory) {
        assert.ok(!manifest.dependencies?.[name], `missing installed dependency ${name} of ${manifest.name}`);
        continue;
      }
      const source = await realpath(directory);
      const dependency = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as Manifest;
      if (packages.get(dependency.name)?.has(dependency.version)) continue;
      await add(dependency, source, await dependencyArchive(source));
    }
  }
  for (const archive of archives) {
    const { stdout } = await run('tar', ['-xzOf', archive, 'package/package.json']);
    const manifest = JSON.parse(stdout) as Manifest;
    await add(manifest, join(workspace, 'packages', basename(manifest.name)), await readFile(archive));
  }
  const downloads: string[] = [];
  const server = createServer((request, response) => {
    const [name, version] = decodeURIComponent(request.url!.slice(1)).split('/-/');
    const versions = packages.get(name!);
    if (versions === undefined) {
      response.writeHead(404).end('{}');
    } else if (version !== undefined) {
      const selected = version.replace(/\.tgz$/u, '');
      const archive = versions.get(selected);
      if (!archive) { response.writeHead(404).end('{}'); return; }
      downloads.push(`${name}@${selected}`);
      response.end(archive.bytes);
    } else {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({
        name, 'dist-tags': { latest: [...versions.keys()].at(-1) },
        versions: Object.fromEntries([...versions].map(([key, { manifest, bytes }]) => [key, {
          ...manifest, dist: { tarball: `${url}${name}/-/${key}.tgz`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` },
        }])),
      }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/`;
  return { url, downloads, close: () => { if (server.listening) server.close(); } };
}

// Check the actual artifacts against the public registries before promoting docs.
// A rehearsal inspects the same files without contacting a registry.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isInvokedAsMain } from '../typescript/scripts/invoked-as-main.mjs';
import { readRelease, releaseVersion } from '../typescript/scripts/npm-release.mjs';

export function artifacts(kind, directory, tag) {
  const { version, distTag } = releaseVersion(tag);
  if (kind === 'npm') {
    const { packages, manifest } = readRelease(directory);
    if (manifest.release.tag !== tag) throw new Error('Wrong npm version');
    return packages.map(({ name, integrity }) => ({
      name,
      url: 'https://registry.npmjs.org/' + encodeURIComponent(name),
      matches: text => {
        const data = JSON.parse(text);
        return data.versions?.[version]?.dist.integrity === integrity && data['dist-tags']?.[distTag] === version;
      },
    }));
  }
  const sha = path => createHash('sha256').update(readFileSync(join(directory, path))).digest('hex');
  const files = readdirSync(directory);
  if (kind === 'pypi') {
    // Match the upload glob. uv also creates a local .gitignore in dist.
    const archives = files.filter(file => !file.startsWith('.'));
    const wheel = archives.find(file => file.endsWith('.whl'));
    const python = version.replace('-rc.', 'rc').replace('-preview.', '.dev').replace('-alpha.', 'a').replace('-beta.', 'b');
    if (archives.length !== 2 || !wheel?.startsWith('tokedex-' + python + '-') || !archives.includes('tokedex-' + python + '.tar.gz')) {
      throw new Error('Expected the versioned Python wheel and source distribution');
    }
    return archives.map(file => {
      const digest = sha(file);
      return { name: file, url: 'https://pypi.org/pypi/tokedex/' + python + '/json',
        matches: text => JSON.parse(text).urls.some(row => !row.yanked && row.filename === file && row.digests.sha256 === digest) };
    });
  }
  if (kind !== 'crates') throw new Error('Unknown publisher');
  const suffix = '-' + version + '.crate';
  const archives = files.filter(file => file.endsWith(suffix));
  if (!archives.includes('tokedex' + suffix)) throw new Error('Missing the Rust SDK');
  return archives.map(file => {
    const name = file.slice(0, -suffix.length);
    const digest = sha(file);
    return { name, url: 'https://index.crates.io/' + name.slice(0, 2) + '/' + name.slice(2, 4) + '/' + name,
      matches: text => text.trim().split('\n').some(line => {
        const row = JSON.parse(line);
        return row.vers === version && !row.yanked && row.cksum === digest;
      }) };
  });
}

export async function verify(kind, pending, { request = fetch, wait = sleep, now = () => performance.now() } = {}) {
  // npm can take over 15 minutes to expose a published version. Include request
  // time in the budget so a slow registry cannot consume the whole release job.
  const npm = kind === 'npm';
  const deadline = npm ? now() + 20 * 60_000 : Infinity;
  for (let attempt = 1; ; attempt++) {
    const missing = [];
    for (const artifact of pending) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        missing.push(artifact);
        continue;
      }
      try {
        const signal = AbortSignal.timeout(Math.min(10_000, Math.ceil(remaining)));
        const response = await request(artifact.url, { signal, cache: 'no-store' });
        if (response.ok && artifact.matches(await response.text())) continue;
      } catch (error) {
        console.warn(artifact.name, error.message);
      }
      missing.push(artifact);
    }
    if (!missing.length) return;
    if (npm && (attempt === 1 || missing.length < pending.length || attempt % 10 === 0)) {
      console.log('Waiting for npm to verify', missing.map(a => a.name).join(', '));
    }
    pending = missing;
    if (!npm && attempt === 30) break;
    const delay = npm && attempt > 6 ? 30_000 : 10_000;
    if (now() + delay >= deadline) break;
    await wait(delay);
  }
  throw new Error('Public artifacts or channels did not match: ' + pending.map(a => a.name).join(', '));
}

if (isInvokedAsMain(import.meta.url)) {
  const [, , kind, directory] = process.argv;
  const expected = artifacts(kind, directory, process.env.RELEASE_TAG);
  if (process.env.PUBLISH === 'true') await verify(kind, expected);
  console.log('Verified', expected.length, kind, 'artifacts for', process.env.RELEASE_TAG);
}

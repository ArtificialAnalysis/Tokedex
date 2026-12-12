import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { isInvokedAsMain } from '../typescript/scripts/invoked-as-main.mjs';

const arches = ['amd64', 'arm64'];
const regctl = (...args) => execFileSync('regctl', args, { encoding: 'utf8', stdio: 'pipe' }).trim();

export function publishTags(source, image, version, channel, run = regctl) {
  function digest(ref, optional = false) {
    try {
      const value = run('manifest', 'head', '--require-digest', ref);
      if (!/^sha256:[a-f0-9]{64}$/u.test(value)) throw new Error('Invalid digest for ' + ref);
      return value;
    } catch (error) {
      // Only an explicit registry 404 means the tag is available.
      if (optional && error.stderr?.includes('not found [http 404]')) return undefined;
      throw error;
    }
  }

  const tags = [...arches.map(arch => arch + '-' + version), version];
  const expected = new Map(tags.map(tag => [tag, digest(source + ':' + tag)]));
  function matches(tag) {
    const ref = image + ':' + tag;
    const found = digest(ref, true);
    if (!found) return false;
    if (found !== expected.get(tag)) throw new Error('Conflicting gateway digest for ' + ref);
    return true;
  }

  // Check the entire set before the first write, then recheck missing tags
  // immediately before copying. Retries reuse the exact manifests already live.
  const missing = tags.filter(tag => !matches(tag));
  for (const tag of missing) {
    if (!matches(tag)) run('image', 'copy', source + ':' + tag, image + ':' + tag);
  }
  for (const tag of tags) {
    if (!matches(tag)) throw new Error('Missing gateway tag ' + tag);
  }
  const target = image + ':' + channel;
  const index = expected.get(version);
  if (digest(target, true) !== index) run('image', 'copy', image + '@' + index, target);
  if (digest(target) !== index) throw new Error('Channel digest mismatch for ' + target);
  return index;
}

if (isInvokedAsMain(import.meta.url)) {
  const { IMAGE, VERSION, CHANNEL, RUNNER_TEMP, GITHUB_STEP_SUMMARY } = process.env;
  const local = 'ocidir://' + mkdtempSync(join(RUNNER_TEMP, 'gateway-oci-'));
  // Build the exact manifest bytes locally from the tested archives. An image
  // ID from the daemon is only a config digest and cannot prove tag equality.
  const refs = arches.map(arch => {
    const ref = local + ':' + arch + '-' + VERSION;
    regctl('image', 'import', ref, join(RUNNER_TEMP, 'gateway-images', 'gateway-' + arch + '.tar'));
    if (regctl('image', 'inspect', ref, '--format', '{{.OS}}/{{.Architecture}}') !== 'linux/' + arch) {
      throw new Error('Unexpected gateway architecture for ' + ref);
    }
    return ref;
  });
  regctl('index', 'create', local + ':' + VERSION, ...refs.flatMap(ref => ['--ref', ref]));
  const index = publishTags(local, IMAGE, VERSION, CHANNEL);
  appendFileSync(GITHUB_STEP_SUMMARY, [
    '### Published gateway image', '', '- Version: ' + IMAGE + ':' + VERSION,
    '- Channel: ' + CHANNEL, '- Platforms: linux/amd64, linux/arm64', '- Digest: ' + index, '',
  ].join('\n'));
}

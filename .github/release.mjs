import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repo = 'ArtificialAnalysis/Tokedex';
const number = '(0|[1-9][0-9]*)';
const versionPattern = new RegExp('^' + [number, number, number].join('\\.') +
  '(?:-(preview|alpha|beta|rc)\\.' + number + ')?$');

function parse(version) {
  const match = typeof version === 'string' && versionPattern.exec(version);
  if (!match || version.length > 120) throw new Error('Expected a version like 1.2.3 or 1.2.3-rc.1');
  const [, major, minor, patch, suffix, serial] = match;
  const rank = ['preview', 'alpha', 'beta', 'rc', undefined].indexOf(suffix);
  return { prerelease: !!suffix, order: [major, minor, patch, rank, serial ?? 0].map(BigInt) };
}

function compare(a, b) {
  const left = parse(a).order;
  const right = parse(b).order;
  const index = left.findIndex((n, i) => n !== right[i]);
  return index < 0 ? 0 : left[index] > right[index] ? 1 : -1;
}

export function validate({ version, channel, stable }, badge, image) {
  const { prerelease } = parse(version);
  if (parse(stable).prerelease || stable !== badge || stable !== image ||
      (prerelease ? channel !== 'prerelease' || compare(version, stable) <= 0 :
        channel !== 'stable' || version !== stable)) throw new Error('Release, channel and stable pins disagree');
  return 'v' + version;
}

// A rerun may resume its own unfinished tag, never move a tag or rewind a channel.
export function checkTag(tag, tags, sha) {
  for (const [existing, target] of tags) {
    if (existing === tag && target !== sha) throw new Error('Release tag already points elsewhere');
    if (compare(existing.slice(1), tag.slice(1)) > 0) throw new Error('A newer version already exists');
  }
  return tags.has(tag);
}

export function requireExport(pulls, sha) {
  if (!pulls.some(pr => pr.merged_at && pr.merge_commit_sha === sha && pr.base.ref === 'main' &&
      pr.head.ref === 'export/aa-router' && pr.head.repo?.full_name === repo)) {
    throw new Error('Only a merged export from this repository can publish');
  }
}

export function plan({ previous, current, badge, image, event, ref, dryVersion }) {
  const push = event === 'push';
  if (push && ref !== 'refs/heads/main') throw new Error('Only main can publish');
  if (previous && !current) throw new Error('Do not delete release.json');
  const tag = current && validate(current, badge, image);
  if (event === 'workflow_dispatch') {
    parse(dryVersion);
    return { tag: 'v' + dryVersion, publish: false };
  }
  if (current && current.version !== previous?.version) {
    if (previous && (compare(current.version, previous.version) <= 0 ||
      (current.channel === 'prerelease' && current.stable !== previous.stable))) {
      throw new Error('Invalid release progression');
    }
    return { tag, publish: push };
  }
  if (previous && (previous.channel !== current.channel || previous.stable !== current.stable)) {
    throw new Error('Do not rewrite an existing release');
  }
  if (push) return { tag: '', publish: false };
  // A workflow PR exercises every build, including prerelease version conversion.
  const [major, minor, patch] = parse(badge).order;
  const version = [major, minor, patch + 1n].join('.') + '-rc.1';
  return { tag: 'v' + version, publish: false };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();
const api = (path, request = gh) => JSON.parse(request('api', 'repos/' + repo + '/' + path));
const manifest = ref => git('ls-tree', ref, '--', 'release.json')
  ? JSON.parse(git('show', ref + ':release.json')) : undefined;

function run(command) {
  const { GITHUB_REF: ref, GITHUB_SHA: sha, GITHUB_EVENT_NAME: event } = process.env;
  const current = manifest('HEAD');
  if (current === null) throw new Error('Invalid release manifest');
  const previous = manifest('HEAD^');
  const badge = readFileSync('docs-website/src/lib/nav-data.mjs', 'utf8').match(/SITE_VERSION = "v([^"]+)"/u)?.[1];
  const image = readFileSync('helm/tokedex/values.yaml', 'utf8').match(/^  tag: "([^"]+)"$/mu)?.[1];
  if (process.env.GITHUB_REPOSITORY !== repo || git('rev-parse', 'HEAD') !== sha) throw new Error('Wrong checkout');
  const { tag, publish } = plan({ previous, current, badge, image, event, ref, dryVersion: process.env.DRY_VERSION });
  if (command === 'plan') {
    // Don't let a later docs-only merge promote an unfinished release.
    if (event === 'push' && current && !publish) {
      const released = api('releases/tags/v' + current.version);
      if (released.draft || released.prerelease !== (current.channel === 'prerelease')) {
        throw new Error('Finish publishing the previous release first');
      }
    }
    console.log(tag ? (publish ? 'Release ' : 'Dry run ') + tag : 'Ordinary merge. No release.');
    appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\npublish=' + publish + '\n');
    return;
  }
  if (!publish || !tag) throw new Error('This event cannot publish');
  publishRelease(command, { current, tag, sha }, gh);
}

export function publishRelease(command, { current, tag, sha }, request) {
  const tags = new Map(request('api', '--paginate', 'repos/' + repo + '/tags?per_page=100',
    '--jq', '.[] | [.name,.commit.sha] | @tsv').split('\n').filter(line => /^v\d/u.test(line)).map(line => line.split('\t')));
  const exists = checkTag(tag, tags, sha);
  if (command === 'reserve') {
    requireExport(api('commits/' + sha + '/pulls', request), sha);
    if (current.channel === 'prerelease' && api('releases/latest', request).tag_name !== 'v' + current.stable) {
      throw new Error('Prereleases must preserve the latest stable version');
    }
    if (!exists) request('api', '--method', 'POST', 'repos/' + repo + '/git/refs', '-f', 'ref=refs/tags/' + tag, '-f', 'sha=' + sha);
    return;
  }
  if (command !== 'finish' || !exists) throw new Error('Missing reserved tag');
  const prerelease = current.channel === 'prerelease';
  const releases = request('api', '--paginate', 'repos/' + repo + '/releases?per_page=100',
    '--jq', '.[] | select(.draft == false) | .tag_name').split('\n');
  if (!releases.includes(tag)) {
    request('release', 'create', tag, '--repo', repo, '--verify-tag', '--generate-notes',
      ...(prerelease ? ['--prerelease', '--latest=false'] : ['--latest']));
  }
  const release = api('releases/tags/' + tag, request);
  if (release.draft || release.prerelease !== prerelease) throw new Error('Unexpected release channel');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) run(process.argv[2]);

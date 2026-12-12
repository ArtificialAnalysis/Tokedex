import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isInvokedAsMain } from '../typescript/scripts/invoked-as-main.mjs';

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
  const main = push && ref === 'refs/heads/main';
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
    if (main) return { tag: '', publish: false, waiting: tag };
    if (push && ref !== 'refs/tags/' + tag) throw new Error('Expected a matching version tag');
    return { tag, publish: push };
  }
  if (previous && (previous.channel !== current.channel || previous.stable !== current.stable)) {
    throw new Error('Do not rewrite an existing release');
  }
  if (main) return { tag: '', publish: false };
  if (push) throw new Error('A tag requires a new release manifest');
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

function inputs(sha) {
  const current = manifest(sha);
  if (current === null) throw new Error('Invalid release manifest');
  const previous = manifest(sha + '^');
  const badge = git('show', sha + ':docs-website/src/lib/nav-data.mjs').match(/SITE_VERSION = "v([^"]+)"/u)?.[1];
  const image = git('show', sha + ':helm/tokedex/values.yaml').match(/^  tag: "([^"]+)"$/mu)?.[1];
  return { previous, current, badge, image };
}

// Read the merged files directly from Git. The operator can stay on the export
// branch and a dirty working tree cannot change the tag or its target.
function start(args) {
  const [version, option] = args;
  if (args.length !== 1 && !(args.length === 2 && option === '--dry-run')) {
    throw new Error('Usage: node .github/release.mjs start VERSION [--dry-run]');
  }
  parse(version);
  git('fetch', '--no-tags', 'origin', 'main');
  const main = git('rev-parse', 'FETCH_HEAD');
  // An ordinary merge carries the manifest forward. Tag only the merge that
  // introduced it, even when the operator runs this command a little later.
  const sha = git('log', '-1', '--first-parent', '--format=%H', main, '--', 'release.json');
  if (!sha) throw new Error('No release manifest on main');
  const data = inputs(sha);
  const { waiting } = plan({ ...data, ref: 'refs/heads/main', event: 'push' });
  if (waiting !== 'v' + version) throw new Error('Expected a new release of v' + version + ' on main');
  const action = option ? 'preview' : 'start';
  const result = publishRelease(action, { current: data.current, tag: waiting, sha, main }, gh);
  console.log(result);
}

function run(command, ...args) {
  if (command === 'start') return start(args);
  const { GITHUB_REF: ref, GITHUB_SHA: sha, GITHUB_EVENT_NAME: event } = process.env;
  if (process.env.GITHUB_REPOSITORY !== repo || git('rev-parse', 'HEAD') !== sha) throw new Error('Wrong checkout');
  const data = inputs(sha);
  const { current } = data;
  const { tag, publish, waiting = '' } = plan({ ...data, event, ref, dryVersion: process.env.DRY_VERSION });
  if (command === 'plan') {
    if (publish) {
      publishRelease('verify', { current, tag, sha }, gh);
    } else if (waiting) {
      const instruction = 'After review, run in Tokedex: node .github/release.mjs start ' + current.version;
      console.log(instruction);
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, instruction + '\n');
    } else if (event === 'push' && current) {
      // Don't let a later docs-only merge promote an unfinished release.
      const released = api('releases/tags/v' + current.version);
      if (released.draft || released.prerelease !== (current.channel === 'prerelease')) {
        throw new Error('Finish publishing the previous release first');
      }
    }
    if (!waiting) console.log(tag ? (publish ? 'Release ' : 'Dry run ') + tag : 'Ordinary merge. No release.');
    appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\npublish=' + publish + '\nwaiting=' + waiting + '\n');
    return;
  }
  if (command !== 'finish' || !publish || !tag) throw new Error('This event cannot publish');
  publishRelease('finish', { current, tag, sha }, gh);
}

export function publishRelease(command, { current, tag, sha, main = sha }, request) {
  const tags = new Map(request('api', '--paginate', 'repos/' + repo + '/tags?per_page=100',
    '--jq', '.[] | [.name,.commit.sha] | @tsv').split('\n').filter(line => /^v\d/u.test(line)).map(line => line.split('\t')));
  const exists = checkTag(tag, tags, sha);
  if (command !== 'finish') {
    requireExport(api('commits/' + sha + '/pulls', request), sha);
    if (current.channel === 'prerelease' && api('releases/latest', request).tag_name !== 'v' + current.stable) {
      throw new Error('Prereleases must preserve the latest stable version');
    }
    if (command === 'verify') {
      if (!exists) throw new Error('Missing reserved tag');
      return;
    }
    if (command !== 'start' && command !== 'preview') throw new Error('Unknown action');
    if (request('api', 'repos/' + repo + '/commits/main', '--jq', '.sha') !== main) {
      throw new Error('Tokedex main has changed. Check the merged export before retrying.');
    }
    if (exists) return tag + ' already exists on ' + sha + '. Check the original Actions run.';
    if (command === 'preview') return 'Would create ' + tag + ' on ' + sha;
    request('api', '--method', 'POST', 'repos/' + repo + '/git/refs', '-f', 'ref=refs/tags/' + tag, '-f', 'sha=' + sha);
    return 'Created ' + tag + ' on ' + sha + '. Follow https://github.com/' + repo + '/actions/workflows/release.yml';
  }
  if (!exists) throw new Error('Missing reserved tag');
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

if (isInvokedAsMain(import.meta.url)) run(...process.argv.slice(2));

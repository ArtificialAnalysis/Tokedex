/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, test, vi } from 'vitest';
import { parseRelease } from '../../src/user-management/shared.js';
import { ManualSteps } from './upgrade-instructions.js';
import { UpdateBanner, UpgradeReview } from './update-banner.js';

const url = 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.5.0';
function release(update: Record<string, unknown> = {}) {
  return parseRelease({ object: 'release', version: '0.4.1', catalogue: null,
    update: { state: 'available', latest: '0.5.0', url, catalogue: 'check', ...update } });
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('Home compares gateway versions without inferring local impact from release metadata', () => {
  for (const catalogue of ['known', 'check']) {
    const html = renderToStaticMarkup(<UpdateBanner release={release({ catalogue })} />);
    assert.match(html, /Gateway 0\.4\.1 → 0\.5\.0/);
    assert.match(html, /Review upgrade/);
    assert.match(html, /Remind me later/);
    assert.match(html, /Model impact unknown/);
    assert.equal(html.includes('Check the catalogue'), catalogue === 'check');
    assert.doesNotMatch(html, /Acknowledge changes|Upgrade now|Schedule upgrade|0 models/);
  }
});

test('Home and Help withhold review for unavailable or incomplete releases', () => {
  for (const update of [{ state: 'off' }, { state: 'source' }, { state: 'stale' }, { state: 'unknown' }, { state: 'current' }, { url: null }]) {
    assert.equal(renderToStaticMarkup(<UpdateBanner release={release(update)} />), '');
    const help = renderToStaticMarkup(<UpdateBanner release={release(update)} help />);
    assert.match(help, /Gateway updates/);
    assert.doesNotMatch(help, /Review upgrade|Remind me later|Release notes/);
  }
});

test('a reminder hides only that target on Home and expires without hiding Help', () => {
  vi.useFakeTimers();
  const until = Date.now() + 60_000;
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'tokedex-upgrade-reminder-0.5.0' ? String(until) : null });
  const home = () => renderToStaticMarkup(<UpdateBanner release={release()} />);
  assert.equal(home(), '');
  assert.match(renderToStaticMarkup(<UpdateBanner release={release()} help />), /Review upgrade/);
  const newer = release({ latest: '0.6.0', url: url.replace('0.5.0', '0.6.0') });
  assert.match(renderToStaticMarkup(<UpdateBanner release={newer} />), /0\.6\.0/);
  vi.setSystemTime(until);
  assert.match(home(), /Review upgrade/);
  vi.stubGlobal('localStorage', { getItem() { throw new Error('Storage disabled'); } });
  assert.match(home(), /Review upgrade/);
});

test('review links to release notes and local recovery instructions without assuming an installation or granting consent', () => {
  const html = renderToStaticMarkup(<UpgradeReview release={release()} onCancel={() => {}} />);
  for (const label of [url, 'Release notes', 'Recovery plan', '/docs/backup-restore/', '/docs/upgrades/', 'Cancel', 'How do you normally start Tokedex?', 'Select installation']) {
    assert.ok(html.includes(label), label);
  }
  assert.doesNotMatch(html, /upgrade-steps|Acknowledge changes|Upgrade now|Schedule upgrade|Created automatically|Preserved/);
});

test('Node instructions offer a pinned command and a preview of the prompt without sending it', () => {
  const html = renderToStaticMarkup(<ManualSteps installation="node" target="2.3.4" />);
  assert.match(html, /npx @tokedex\/cli@2\.3\.4 gateway run/u);
  assert.match(html, /@tokedex\/gateway@2\.3\.4 catalogue check<\/code><\/pre>.*Copy check command.*@tokedex\/cli@2\.3\.4 gateway run<\/code><\/pre>.*Copy start command/su);
  assert.ok(html.indexOf('complete backup') < html.indexOf('Copy check command'));
  assert.match(html, /Copy prompt for your agent/u);
  assert.match(html, /Preview prompt/u);
  assert.match(html, /ask before making any changes/u);
});

test('guided steps reflect only the selected installation and require checks after upgrade', () => {
  for (const [installation, detail, command] of [
    ['docker', 'persistent volume', 'docker pull'], ['compose', 'one-off gateway service', 'docker compose run'],
    ['kubernetes', 'chart tests', 'helm upgrade'], ['source', 'original state directory', 'npm run build'],
  ] as const) {
    const html = renderToStaticMarkup(<ManualSteps installation={installation} target="0.5.0" />);
    assert.ok(html.includes(detail), installation);
    assert.ok(html.includes(command), installation);
    assert.match(html, /Stop if the check fails, reports a conflict or unexpected result/);
    assert.match(html, /\/readyz.*readiness, the running version, the active catalogue/);
    assert.doesNotMatch(renderToStaticMarkup(<ManualSteps installation={installation} target="" />), /Copy \w+ command/u);
  }
});

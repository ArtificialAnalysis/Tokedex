/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';
import { installationChoices, upgradeInstructions } from '../../src/upgrade-instructions.js';
import { ManualSteps, UpgradeInstructions } from './upgrade-instructions.js';

const target = '1.2.3';
const escaped = (text: string) => renderToStaticMarkup(<>{text}</>);

test('manual upgrades start with no inferred installation and ask for a version only without a release target', () => {
  const known = renderToStaticMarkup(<UpgradeInstructions version={target} />);
  const unknown = renderToStaticMarkup(<UpgradeInstructions />);
  assert.doesNotMatch(known, /Target version/);
  assert.doesNotMatch(unknown, /Target version/);
  assert.match(renderToStaticMarkup(<UpgradeInstructions initial="node" />), /Target version/);
  for (const html of [known, unknown]) {
    assert.match(html, /How do you normally start Tokedex/);
    assert.match(html, /<option value="" selected="">Select installation/);
    for (const { label } of installationChoices) assert.ok(html.includes(escaped(label)), label);
    assert.equal(html.match(/href="\/docs\/upgrades\/"/gu)?.length, 1);
    assert.doesNotMatch(html, /Copy (?:\w+ )?command|Copy prompt|Upgrade now/u);
  }
});

test('each manual path shows the shared steps, command and complete prompt with separate copy controls', () => {
  assert.deepEqual(installationChoices.map(({ id }) => id).sort(), ['compose', 'docker', 'kubernetes', 'node', 'npx-docker', 'source']);
  for (const { id } of installationChoices) {
    const expected = upgradeInstructions(id, 'upgrade', target);
    assert.ok(expected, id);
    const html = renderToStaticMarkup(<ManualSteps installation={id} target={target} />);
    assert.ok(html.includes(escaped(expected.prompt)), id);
    for (const { text, command, copyLabel } of expected.steps) {
      assert.ok(html.includes(escaped(text)), id);
      if (command) {
        assert.ok(command.includes(target), id);
        assert.ok(html.includes(escaped(command)), id);
        assert.ok(copyLabel && html.includes(escaped(copyLabel)), id);
      }
    }
    const steps = html.slice(html.indexOf('<ol'), html.indexOf('</ol>'));
    assert.match(steps, /backup/iu);
    assert.match(steps, /conflict/iu);
    assert.match(steps, /running version/iu);
    assert.match(steps, /active catalogue/iu);
    assert.match(steps, /\/readyz/u);
    if (id === 'kubernetes') {
      assert.match(steps, /chart checks/iu);
      assert.match(steps, /helm test/u);
    } else {
      assert.match(steps, /catalogue check/u);
    }
    assert.match(html, /Do it yourself/);
    assert.match(html, /Ask your agent/);
    assert.match(html, /Copy \w+ command/u);
    assert.match(html, /Copy prompt for your agent/);
    assert.match(html, /Preview prompt/);
    assert.match(html, /Nothing is sent/);
    assert.match(html, /aria-expanded="false" aria-controls="([^"]+)"[\s\S]*<pre id="\1"[^>]* hidden=""/u);
    assert.doesNotMatch(html, /Upgrade now|Schedule upgrade|<form|href=/);
  }
});

test('invalid targets and unknown installations cannot offer copy actions or reflect input', () => {
  const installation = installationChoices[0]!.id;
  for (const [id, version] of [[installation, '1.2.3-rc.1'], [installation, '1.2.3; unwanted'], ['unwanted', target]] as const) {
    const html = renderToStaticMarkup(<ManualSteps installation={id} target={version} />);
    assert.match(html, /role="alert"/);
    assert.doesNotMatch(html, /<button|<pre|unwanted/);
  }
});

test('manual guidance names the matching Run with view before and after entering a target', () => {
  for (const [installation, view] of [
    ['node', 'npm'], ['npx-docker', 'Docker'], ['docker', 'Docker'],
    ['compose', 'Docker'], ['kubernetes', 'Kubernetes'], ['source', 'npm'],
  ] as const) {
    for (const version of ['', target]) {
      const html = renderToStaticMarkup(<ManualSteps installation={installation} target={version} />);
      assert.ok(html.replace(/<[^>]*>/gu, '').includes(`Run with to ${view}.`), installation);
      assert.equal(/Copy \w+ command/u.test(html), Boolean(version));
      assert.match(html, /Copy prompt for your agent/u);
    }
  }
});

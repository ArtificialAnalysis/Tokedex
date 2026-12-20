import assert from 'node:assert/strict';
import { test } from 'vitest';
import { installationChoices, upgradeInstructions } from './upgrade-instructions.js';

test('manual upgrades pin each launcher and preserve installation settings', () => {
  const version = '2.3.4';
  const cases = [
    ['node', `npx @tokedex/cli@${version} gateway run`, '~/.tokedex'],
    ['npx-docker', `npx @tokedex/cli@${version} gateway run --docker`, 'tokedex-gateway-data'],
    ['docker', `docker pull tokedex/gateway:${version}`, 'port bindings'],
    ['compose', `TOKEDEX_GATEWAY_IMAGE=tokedex/gateway:${version}`, 'project name'],
    ['kubernetes', `image.tag=${version}`, 'image.digest='],
    ['source', `refs/tags/v${version}`, '--store'],
  ] as const;
  assert.deepEqual(installationChoices.map(({ id }) => id), cases.map(([id]) => id));
  for (const [id, command, setting] of cases) {
    const guide = upgradeInstructions(id, 'upgrade', version);
    assert.ok(guide && guide.prompt.includes(setting), id);
    assert.ok(guide.steps.some((step) => step.command?.includes(command)), id);
    let position = -1;
    for (const step of guide.steps) {
      if (!step.command) continue;
      assert.match(step.copyLabel ?? '', /^Copy \w+ command$/u);
      const next = guide.prompt.indexOf(step.command);
      assert.ok(next > position, id);
      position = next;
    }
    assert.match(guide.prompt, /ask before making any changes/u);
    assert.match(guide.prompt, /Never reveal secrets.*bypass conflicts/u);
    assert.match(guide.prompt, /complete backup.*[\s\S]*\/readyz/u);
    assert.doesNotMatch(guide.prompt, /latest|--force|--no-hooks|down -v|X\.Y\.Z/u);
    const recovery = upgradeInstructions(id, 'recover');
    assert.ok(recovery);
    assert.match(recovery.prompt, /Ask me for the exact release that upgraded the stored catalogue/u);
    assert.ok(recovery.steps.some((step) => step.command?.includes('X.Y.Z')), id);
    assert.doesNotMatch(recovery.prompt, /latest|minimum/u);
  }
});

test('unknown installations and invalid release inputs never produce commands', () => {
  for (const id of ['constructor', '__proto__', 'other']) assert.equal(upgradeInstructions(id, 'recover'), undefined);
  for (const version of ['', 'v1.2.3', '1.2.3-rc.1', '1.0.0+build', '01.2.3', '1.2', 'latest', '1.2.3\n', '1.2.3;echo', '1.2.$(id)', '9007199254740992.1.0']) {
    assert.equal(upgradeInstructions('node', 'recover', version), undefined);
  }
});

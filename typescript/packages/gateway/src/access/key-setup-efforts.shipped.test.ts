// The shipped catalogue's GLM-5.4, whose GMI Cloud deployment admits only
// effort max: every member shares only max, so the catalogue alone sets a
// coding agent up at max, and an unrestricted key's own view offers what the
// other members share.

import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { agentConnection, agentSetupModels } from '../../../gateway-dashboard/src/agent-configs.js';
import { controlRequests, parseCatalogueModels, parseKeySetupEfforts, withKeySetupEfforts } from '../../../gateway-dashboard/src/user-management/shared.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { compiledCredentials } from '../control-plane/credential-bindings.js';
import { MASTER_AUTH, accessHarness, type AccessHarness } from './control-plane.fixtures.js';

const MODEL = 'z-ai/glm-5.4';

describe('GLM-5.4\'s coding-agent setup effort, with GMI Cloud fixed at max', () => {
  let harness: AccessHarness;

  beforeAll(async () => {
    const installed = createInstalledCompiledGatewayAuthority();
    // Every key credential the catalogue binds, synthetic, so every host is ready.
    const providerEnv = Object.fromEntries(compiledCredentials(installed.authoring).filter(({ kind }) => kind === 'key').map(({ name }) => [name, 'synthetic-provider-key']));
    harness = await accessHarness({ installed, providerEnv });
  });

  afterAll(async () => {
    await harness.close();
  });

  async function read(path: string): Promise<unknown> {
    const response = await harness.request(path, { headers: MASTER_AUTH });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }

  it('shares only max, and offers an unrestricted key low, high and max, so its setups default to high', async () => {
    const rows = parseCatalogueModels(await read(controlRequests.catalogueModels().url));
    const glm = rows.find((row) => row.id === MODEL)!;
    const dialects = glm.clientDialects;
    assert.ok(dialects.length > 0);
    for (const dialect of dialects) {
      assert.deepEqual([glm.clientProfiles![dialect]!.sharedReasoningEfforts, glm.clientProfiles![dialect]!.setupReasoningEfforts], [['max'], undefined], dialect);
    }

    const created = await harness.request('/control/v1/inference-keys', {
      method: 'POST',
      headers: { ...MASTER_AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'unrestricted', allowedModels: null, expiresIn: 'never' }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const keyId = ((await created.json()) as { id: string }).id;
    const efforts = parseKeySetupEfforts(await read(controlRequests.keySetupEfforts(keyId).url));
    assert.deepEqual(
      efforts.filter((row) => row.id === MODEL).map((row) => [row.clientDialect, row.setupReasoningEfforts]).sort(),
      dialects.map((dialect) => [dialect, ['low', 'high', 'max']]).sort(),
    );

    // Codex (Responses) and OpenCode (Chat): the catalogue alone sets them up at max, the key's view at high.
    const keyed = withKeySetupEfforts(rows, efforts);
    for (const agent of ['codex', 'opencode'] as const) {
      const effort = (catalogue: typeof rows) => agentConnection(agent, { models: agentSetupModels(agent, catalogue, [MODEL]), catalogue }).effort;
      assert.deepEqual([effort(rows), effort(keyed)], ['max', 'high'], agent);
    }
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { RequestSpec } from '../../../src/client.js';
import type { PrincipalKind } from '../../../src/user-management/shared-dto.js';
import { putAccessRequest, type AccessSubject } from '../../../src/user-management/workspaces.js';
import { accessDrawerStart, accessDrawerTarget, accessManager, tickedWorkspaces } from './workspace-access.js';

const MODEL: AccessSubject = { kind: 'model', id: 'fixture/drawer-model', label: 'fixture/drawer-model' };
const WORKSPACES = [{ id: 'ws_first' }, { id: 'ws_second' }, { id: 'ws_third' }];

/** The body a request sends, as the gateway reads it. */
function sent(spec: RequestSpec): unknown {
  return JSON.parse(spec.body ?? 'null');
}

describe("a model's workspace access drawer", () => {

  it('starts on Selected with the workspaces a restricted model is on in, none of them when it is off everywhere', () => {
    const restricted = accessDrawerStart({ workspaces: [{ id: 'ws_second' }] }, WORKSPACES);
    assert.deepEqual([restricted.mode, [...restricted.chosen]], ['selected', ['ws_second']]);
    const nowhere = accessDrawerStart({ workspaces: [] }, WORKSPACES);
    assert.deepEqual([nowhere.mode, [...nowhere.chosen]], ['selected', []]);
    assert.deepEqual(accessDrawerTarget(nowhere.mode, nowhere.chosen), [], 'off everywhere is an empty list, not every workspace');
  });

  it('sends the workspaces ticked in its dry run, and every workspace once All is chosen again', () => {
    const start = accessDrawerStart(undefined, WORKSPACES);
    const chosen = tickedWorkspaces(tickedWorkspaces(start.chosen, 'ws_second', false), 'ws_third', false);
    assert.deepEqual([...start.chosen], ['ws_first', 'ws_second', 'ws_third'], 'ticking makes a new set; the one it started from is kept');
    const preview = putAccessRequest(MODEL, accessDrawerTarget('selected', chosen), {}, true);
    assert.deepEqual([preview.method, preview.url], ['PUT', '/control/v1/policy/model-access?dryRun=true']);
    assert.deepEqual(sent(preview), { modelId: MODEL.id, workspaces: ['ws_first'] });
    // Ticked again, a workspace is sent again; All sends no list, whatever is ticked.
    assert.deepEqual(sent(putAccessRequest(MODEL, accessDrawerTarget('selected', tickedWorkspaces(chosen, 'ws_third', true)), {}, true)), { modelId: MODEL.id, workspaces: ['ws_first', 'ws_third'] });
    assert.deepEqual(sent(putAccessRequest(MODEL, accessDrawerTarget('all', chosen), {}, true)), { modelId: MODEL.id, workspaces: 'all' });
  });

  it("is offered only to whoever holds workspaces.manage install-wide, as the gateway's access writes ask", () => {
    const open = (modelId: string) => modelId;
    const holding = (kind: PrincipalKind, permissions: readonly string[], installPermissions: readonly string[]) => ({ kind, permissions, installPermissions });
    assert.equal(accessManager(holding('user', ['workspaces.manage', 'workspaces.read'], ['workspaces.manage', 'workspaces.read']), open), open);
    assert.equal(accessManager(holding('management_key', ['workspaces.manage'], ['workspaces.manage']), open), open, 'an admin key that holds it install-wide');
    assert.equal(accessManager(holding('master', [], []), open), open, 'the master key holds everything everywhere');
    assert.equal(accessManager(holding('management_key', ['workspaces.manage', 'workspaces.read'], ['workspaces.read']), open), undefined, 'not when it is held only in some workspaces: the write is refused');
    for (const held of [['workspaces.read'], ['catalogue.manage', 'users.manage'], []]) {
      assert.equal(accessManager(holding('user', held, held), open), undefined, `not with ${held.join(', ') || 'nothing'}`);
    }
    assert.equal(accessManager(null, open), undefined, 'nor before the principal is read, or on a gateway without user management');
  });
});

// A key's Connect tab: how to point a coding agent at this gateway with the
// key, each harness naming a model the key can call on the API it speaks
// (`AgentSetup`). The key itself is never shown here: it was shown once,
// when it was made, and each setup reads it from `TOKEDEX_API_KEY`.

import { KEY_VARIABLE } from '../../../src/agent-configs.js';
import type { KeyView } from '../../../src/user-management/shared-dto.js';
import { AgentSetup } from './agent-setup.js';

export function ConnectAgents({ keyView }: { keyView: Pick<KeyView, 'id' | 'allowedModels'> }) {
  return (
    <div className="connect-agents">
      <AgentSetup
        keyId={keyView.id}
        token={null}
        allowedModels={keyView.allowedModels}
        keyPanel={null}
        exportHint={
          <p>
            Export your saved key as <code>{KEY_VARIABLE}</code> in the shell where you start your coding agent. If you’ve lost the key, rotate it.
          </p>
        }
      />
    </div>
  );
}

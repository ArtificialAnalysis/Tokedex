// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { useRef, useState } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import { controlCurl } from '../../../src/user-management/shared.js';
import { HighlightedCode } from '../highlighted-code.js';
import { CopyButton } from './copy-button.js';
import { Modal } from './modal.js';

/**
 * "Copy as curl" for a drawer's request: the same change as a script would
 * make it, with the admin key read from `$TOKEDEX_ADMIN_KEY`. Nothing on
 * this page is a credential, so the command is safe to paste anywhere. A
 * change only a signed-in session may make has no such command, since every
 * key is refused it: none is offered, and the page's own button makes it.
 */
export function CopyAsCurl({ spec }: { spec: RequestSpec | null }) {
  const [manualCommand, setManualCommand] = useState<string | null>(null);
  const commandRegion = useRef<HTMLPreElement>(null);
  function selectCommand() {
    const region = commandRegion.current;
    if (!region) return;
    region.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(region);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  if (spec === null || spec.sessionOnly === true) return null;
  const command = controlCurl(spec, window.location.origin);
  return (
    <>
      <CopyButton
        text={command}
        label="Copy as curl"
        className="btn btn-ghost"
        failureAction={<button type="button" className="link-button" onClick={() => setManualCommand(command)}>Show command</button>}
      />
      {manualCommand !== null && (
        <Modal
          title="Copy command"
          subtitle="Select the command and copy it with your keyboard or context menu."
          initialFocus=".copy-manual-text"
          onClose={() => setManualCommand(null)}
          footer={<button type="button" className="btn btn-secondary" onClick={() => setManualCommand(null)}>Done</button>}
        >
          <pre
            ref={commandRegion}
            className="mono copy-manual-text"
            aria-label="curl command"
            role="region"
            tabIndex={0}
            onFocus={selectCommand}
          ><HighlightedCode text={manualCommand} language="shell" /></pre>
          <button type="button" className="btn btn-ghost" onClick={selectCommand}>Select command</button>
        </Modal>
      )}
    </>
  );
}

import { useId, useState } from 'react';
import { classifyAccessToken, parseAccessToken } from '../../../src/access-token-grammar.js';
import { pastedTokenLookup } from '../../../src/user-management/shared.js';
import type { KeyType } from '../../../src/user-management/shared-dto.js';

/**
 * Found a key in a log or a chat? Paste it here to open it. The token is
 * read in this browser with the shared grammar (checksum included), only its
 * public key id is kept, and the field is cleared at once: the secret never
 * leaves the page and is never stored. A paste that is not a key says why,
 * beside the field or, with `onMessage`, wherever the caller shows it (a
 * table's bar has no room for a sentence).
 */
export function PasteToFind({ onFound, onMessage }: { onFound: (type: KeyType, keyId: string) => void; onMessage?: (message: string) => void }) {
  const id = useId();
  const [value, setValue] = useState('');
  const [own, setOwn] = useState('');
  const setMessage = onMessage ?? setOwn;
  function find(pasted: string) {
    const token = pasted.trim();
    setValue('');
    if (token === '') return;
    const found = pastedTokenLookup(classifyAccessToken(token), parseAccessToken(token, ['ik', 'mk']));
    if (found.kind === 'key') {
      setMessage('');
      onFound(found.type, found.keyId);
    } else setMessage(found.message);
  }
  return (
    <form
      className="row"
      role="search"
      aria-label="Find a key by pasting it"
      onSubmit={(event) => {
        event.preventDefault();
        find(value);
      }}
    >
      <label className="sr-only" htmlFor={`${id}-paste`}>
        Paste a key to find it
      </label>
      <input
        id={`${id}-paste`}
        className="input paste-find mono"
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder="Paste a key to find it"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onPaste={(event) => {
          event.preventDefault();
          find(event.clipboardData.getData('text'));
        }}
        aria-describedby={onMessage === undefined ? `${id}-message` : undefined}
      />
      {onMessage === undefined && (
        <span id={`${id}-message`} className={own ? 'form-error' : 'sr-only'} role="status" aria-live="polite">
          {own}
        </span>
      )}
    </form>
  );
}

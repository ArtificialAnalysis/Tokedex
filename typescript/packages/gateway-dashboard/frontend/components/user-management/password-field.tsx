// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { useId, useState, type Ref } from 'react';
import { minPasswordLength, passwordHint, passwordLength } from '../../../src/user-management/shared.js';
import type { AuthConfigView } from '../../../src/user-management/shared-dto.js';
import { Icon } from '../nav-icon.js';

/**
 * A password input with its show/hide control inside the field, at its right
 * edge: the one way the dashboard lets a person check what they typed, for
 * every password they type (signing in, confirming it's them, setting one).
 * The control says what it does next ("Show password") and whether it is on.
 */
export function PasswordInput({
  id,
  value,
  onChange,
  autoComplete,
  describedBy,
  invalid = false,
  disabled = false,
  autoFocus = false,
  inputRef,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: 'current-password' | 'new-password' | 'off';
  describedBy?: string;
  invalid?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const [shown, setShown] = useState(false);
  return (
    <span className="password-input">
      <input
        ref={inputRef}
        id={id}
        className="input"
        type={shown ? 'text' : 'password'}
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-describedby={describedBy || undefined}
        aria-invalid={invalid ? true : undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        className="password-toggle"
        aria-controls={id}
        aria-pressed={shown}
        aria-label={shown ? 'Hide password' : 'Show password'}
        title={shown ? 'Hide password' : 'Show password'}
        disabled={disabled}
        onClick={() => setShown((was) => !was)}
      >
        <Icon name={shown ? 'eye-off' : 'eye'} />
      </button>
    </span>
  );
}

/**
 * A field that asks for a new password. It states the install's rules before
 * anyone types, counts while the password is still short, lets the person see
 * what they typed, and shows the gateway's refusal under the field it is
 * about. Only length is checked here, counted as the gateway counts it; the
 * gateway judges the rest and says why.
 */
export function NewPasswordField({
  label,
  value,
  onChange,
  config,
  more = '',
  error = '',
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  config: Pick<AuthConfigView, 'methods'>;
  /** Said after the rules, such as what changing it ends. */
  more?: string;
  /** The gateway's refusal of this password, when it named this field. */
  error?: string;
}) {
  const id = useId();
  const min = minPasswordLength(config);
  const length = passwordLength(value);
  const short = min !== null && value !== '' && length < min;
  const describedBy = [`${id}-hint`, short ? `${id}-count` : '', error ? `${id}-error` : ''].filter((part) => part !== '').join(' ');
  return (
    <div className="field">
      <label className="field-label" htmlFor={`${id}-input`}>
        {label}
      </label>
      <PasswordInput id={`${id}-input`} value={value} onChange={onChange} autoComplete="new-password" describedBy={describedBy} invalid={error !== ''} />
      <span id={`${id}-hint`} className="field-hint">
        {passwordHint(config, more)}
      </span>
      {short && (
        <span id={`${id}-count`} className="field-hint">
          {length} of {min} characters
        </span>
      )}
      {error && (
        <span id={`${id}-error`} className="form-error" role="alert">
          {sentence(error)}
        </span>
      )}
    </div>
  );
}

/** The gateway's refusals start in lower case, to read inside a longer line; under a field they stand alone. */
export function sentence(message: string): string {
  return message.replace(/^./, (first) => first.toUpperCase());
}

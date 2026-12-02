// Known live failures. This module imports nothing, so live-ledger.mjs can read it.

/**
 * Deployments whose live calls fail for a known reason, being fixed where the
 * catalogue is made or with the provider, each with why. Strict, like the
 * parity SKIPS: a listed deployment's failure is expected and doesn't fail the
 * run, and a pass does, until its entry is removed.
 */
export const KNOWN_FAILURES = Object.freeze({});

/** A call's outcome against KNOWN_FAILURES: passed, failed, expected-failure or unexpected-pass. */
export function verdict(record, known = KNOWN_FAILURES) {
  const passed = record.disposition === 'passed';
  if (known[record.deploymentId] === undefined) return passed ? 'passed' : 'failed';
  return passed ? 'unexpected-pass' : 'expected-failure';
}

/**
 * The deployment a cell id (`<surface>/<create|stream>/<deployment>`, or `…/pinned/<provider>/<api format>/<deployment>`) names.
 * An ordered or agentic cell's id does not parse to its deployment, so live-ledger.mjs reads the one its test reports instead.
 */
export const cellDeployment = (id) => {
  const key = id.split('/').slice(2);
  return (key[0] === 'pinned' ? key.slice(3) : key).join('/');
};

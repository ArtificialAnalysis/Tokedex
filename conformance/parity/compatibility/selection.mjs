import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

export const languages = ['typescript', 'python', 'rust'];

export function selection(args, env) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      goldens: { type: 'boolean' },
      catalogue: { type: 'boolean' },
      case: { type: 'string' },
      language: { type: 'string' },
    },
  });
  assert.equal(new Set(tokens.map((t) => t.name)).size, tokens.length, 'Duplicate parity selector');
  assert.ok(!(values.goldens && values.catalogue), 'Select one part or neither');
  const filter = values.case ?? env.TOKEDEX_PARITY_CASE;
  if (filter !== undefined) {
    assert.ok(filter.trim(), 'Expected a non-empty SDK check ID');
    assert.ok(!values.goldens, 'A case ID selects the catalogue comparison');
    assert.ok(!env.CI || env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'Automatic CI must run the complete matrix');
  }
  if (values.language !== undefined) {
    assert.ok(filter, '--language requires --case');
    assert.ok(languages.includes(values.language), 'Unknown SDK language');
  }
  return {
    filter,
    drivers: values.language ? [values.language] : languages,
    goldens: !values.catalogue && !filter,
    catalogue: !values.goldens,
  };
}

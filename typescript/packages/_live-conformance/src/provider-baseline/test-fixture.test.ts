import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { PROVIDER_BASELINE_IMPLEMENTATION_PATHS } from './contracts.js';

// This test-only archive shape is deliberately not a CompiledProviderConfiguration.
interface ArchivedCompiledIdentity {
  readonly revisionInputs: { readonly reviewedSourceDigest: string };
  readonly revision: string;
  readonly contentDigest: string;
  readonly tenantId: string;
  readonly deployments: readonly {
    readonly deploymentId: string;
    readonly providerId: string;
    readonly providerApiId: string;
    readonly modelId: string;
    readonly operations: readonly { readonly operationId: string }[];
    readonly limits: { readonly maxNativeAttempts: number };
  }[];
}

export function inspectArchivedCompiledBytes(bytes: string): ArchivedCompiledIdentity {
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '669d19a7535ae7bc99f8c96c6659563b85961b44b33455151eae6ffb6bc6ce66',
    'historical compiled artifact bytes changed; do not regenerate or re-seal');
  return JSON.parse(bytes) as ArchivedCompiledIdentity;
}

export function reviewedCompiledFixture(): ArchivedCompiledIdentity {
  return inspectArchivedCompiledBytes(readFileSync(
    new URL('../../../../catalogue/fixtures/frozen/provider-baseline/compiled.golden.v1.json', import.meta.url),
    'utf8',
  ));
}

export function implementationSourceRecords(version = 1) {
  return PROVIDER_BASELINE_IMPLEMENTATION_PATHS.map((repoRelativePath) => ({
    repoRelativePath,
    sourceText: `// reviewed provider-baseline implementation fixture ${String(version)}: ${repoRelativePath}\n`,
  }));
}

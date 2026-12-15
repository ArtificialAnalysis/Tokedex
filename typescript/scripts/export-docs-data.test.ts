// The committed docs data matches what export-docs-data.ts builds from the
// source tables and the compiled catalogue: the docs site's data files, the
// examples' and the dashboard's model modules, and the READMEs whose fenced
// code follows a changed example model. `pnpm export:docs-data` rewrites any
// that drifted (`vitest -u`).
import { relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { docsDataFiles, preferredPublicModelIds, REPOSITORY_ROOT } from './export-docs-data.js';

describe('docs data', () => {
  const files = docsDataFiles();

  it('covers every file the docs-data export writes', () => {
    expect(files.map(({ path }) => relative(REPOSITORY_ROOT, path)).sort()).toEqual([
      'README.md',
      'docs-website/src/data/errors.json',
      'docs-website/src/data/example-models.json',
      'docs-website/src/data/model-catalog.json',
      'docs-website/src/data/sdk-errors.json',
      'typescript/examples/README.md',
      'typescript/examples/models.ts',
      'typescript/packages/gateway-dashboard/src/example-models.generated.ts',
      'typescript/packages/gateway/README.md',
      'typescript/packages/sdk/README.md',
    ]);
  });

  for (const { path, content } of files) {
    it(relative(REPOSITORY_ROOT, path), async () => {
      await expect(content).toMatchFileSnapshot(path);
    });
  }
});

describe('catalog model IDs', () => {
  it('names the listed model ID with the most deployments, and the first one on a tie', () => {
    const group = (canonicalModelId: string, publicModelId: string, deploymentIds: string[], extra: { enabled?: boolean; listed?: boolean; addressable?: false } = {}) => ({
      canonicalModelId, publicModelId, deploymentIds, enabled: extra.enabled ?? true, discovery: { listed: extra.listed ?? true },
      ...(extra.addressable === undefined ? {} : { addressable: extra.addressable }),
    });
    expect(Object.fromEntries(preferredPublicModelIds([
      group('model-a', 'maker/a-fast', ['d1']),
      group('model-a', 'maker/a', ['d1', 'd2']),
      group('model-a', 'maker/a', ['d3']),
      group('model-a', 'maker/a-unlisted', ['d1', 'd2', 'd3', 'd4'], { listed: false }),
      group('model-a', 'maker/a-disabled', ['d1', 'd2', 'd3', 'd4'], { enabled: false }),
      group('model-a', 'maker/a-hidden', ['d1', 'd2', 'd3', 'd4'], { addressable: false }),
      group('model-b', 'maker/b.1', ['d5']),
      group('model-b', 'maker/b-1', ['d5']),
      group('model-c', 'maker/c', ['d6'], { listed: false }),
    ]))).toEqual({ 'model-a': 'maker/a', 'model-b': 'maker/b.1' });
  });
});

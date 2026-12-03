import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { onTestFinished, test } from 'vitest';
import { home, storeEnv, seeded, retire, gateway } from './run.fixtures.js';

// The installed catalogue exercises the real output budget, including every router.
test('catalogue reviews print what is removed in full', async () => {
  const root = home();
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const retired = 'synthetic-retired-model';
  const dialect = retire(await seeded(root), retired);
  const preview = await gateway(['catalogue', 'preview', '--json=review'], storeEnv(root));
  assert.equal(preview.code, 0, preview.stderr);
  assert.ok(!preview.stdout.includes('█'), preview.stdout);
  const review = (JSON.parse(preview.stdout) as { data: { review: Record<string, unknown> } }).data.review;
  assert.deepEqual((review['removed'] as Array<{ publicModelId: string; clientDialectId: string }>).map((entry) => [entry.publicModelId, entry.clientDialectId]), [[retired, dialect]]);
  const { effective } = review['detachedPlan'] as { effective: { routers: { rankings?: { ranking: { order: string[] } }[] }[] } };
  const rankings = effective.routers.flatMap((router) => router.rankings ?? []);
  assert.ok(rankings.some(({ ranking }) => ranking.order.length > 0), 'the review still prints the router ranking order');
  for (const { ranking } of rankings) assert.deepEqual(Object.keys(ranking), ['order']);
});

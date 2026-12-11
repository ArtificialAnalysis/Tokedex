import assert from 'node:assert/strict';
import { test } from 'vitest';
import { issueReportUrl } from './issue-report.js';

test('issue report opens a short GitHub draft with release metadata and minimal browser context', () => {
  const uri = issueReportUrl({ release: { environment: 'preview', commit_sha: 'abc123' } }, { pathname: '/requests/', userAgent: 'Test browser' });
  assert.equal(uri.split('?')[0], 'https://github.com/ArtificialAnalysis/Tokedex/issues/new');
  const params = new URLSearchParams(uri.split('?')[1]);
  assert.deepEqual([...params.keys()], ['body']);
  assert.equal(params.get('body'), 'What happened, or what I need:\r\n\r\nWhat I expected (for a bug):\r\n\r\nSteps to reproduce (for a bug):\r\n1. \r\n\r\nEnvironment: preview\r\nCommit: abc123\r\nBrowser: Test browser\r\nPage path: /requests/');
});

test('issue report encodes reserved characters and Unicode without adding query fields', () => {
  const commit = '修正&body=other#fragment ?+%= / café 雪';
  const environment = 'préview &?#+%=';
  const userAgent = 'Browser / 雪 &?#+%=';
  const pathname = '/café/雪 &+%=/';
  const uri = issueReportUrl({ release: { environment, commit_sha: commit } }, { pathname, userAgent });
  for (const value of [commit, environment, userAgent, pathname]) assert.ok(uri.includes(encodeURIComponent(value).replaceAll('%20', '+')));
  const params = new URLSearchParams(uri.split('?')[1]);
  assert.deepEqual([...params.keys()], ['body']);
  assert.ok(params.get('body')?.includes(`Commit: ${commit}`));
  assert.ok(params.get('body')?.includes(`Environment: ${environment}`));
  assert.ok(params.get('body')?.includes(`Browser: ${userAgent}`));
  assert.ok(params.get('body')?.includes(`Page path: ${pathname}`));
});

test('issue report handles unavailable endpoint data and missing commit without inventing a version', () => {
  for (const metadata of [undefined, null, {}, { release: null }, { release: 'bad' }, { release: { environment: ' ', commit_sha: 123 } }]) {
    const body = new URLSearchParams(issueReportUrl(metadata).split('?')[1]).get('body');
    assert.ok(body?.includes('Environment: unknown\r\nCommit: not reported'));
    assert.doesNotMatch(body!, /version/i);
  }
  const body = new URLSearchParams(issueReportUrl({ release: { environment: 'production' } }).split('?')[1]).get('body');
  assert.ok(body?.includes('Environment: production\r\nCommit: not reported'));
});

test('issue report names the release a signed-in read reported, before its environment', () => {
  const body = new URLSearchParams(issueReportUrl({ release: { environment: 'production' } }, undefined, '0.4.1').split('?')[1]).get('body');
  assert.ok(body?.includes('Version: 0.4.1\r\nEnvironment: production\r\nCommit: not reported'));
});

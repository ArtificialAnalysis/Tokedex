// Only projected evidence is publishable. HTTP exchanges, credential
// fixtures and raw SDK observations stay in the temporary test directory.
import { mkdirSync, appendFileSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { checks, languages } from '../../../../../../conformance/parity/compatibility/inventory.mjs';
import { reconcile } from './catalogue-compare.fixtures.mjs';

const hash = (id) => createHash('sha256').update(JSON.stringify(id)).digest('hex').slice(0, 16);
const inline = (value) =>
  String(value)
    .replaceAll('|', '&#124;')
    .replace(/[\r\n]/gu, ' ');
const line = (values) => '| ' + values.map(inline).join(' | ') + ' |';
function outcomes(drivers) {
  return Object.fromEntries(drivers.map((l) => [l, { matched: 0, untested: 0, different: 0 }]));
}
const state = ({ issues }, r) => (issues.length ? 'different' : r.gap ? 'untested' : 'matched');
// The same deployment can be reachable through several bindings or on
// fallback only. Count each incomplete binding once and retain its paths.
export function searchCoverage() {
  const bindings = new Map();
  const counts = { captured: 0, controlled: 0, 'request only': 0, 'provider limitation': 0 };
  return {
    observe(row, ref) {
      const proof = ref.searchProof?.[row.id];
      if (ref.issue || !row.task.startsWith('search-')) return;
      const turn = ref.turns[0];
      if (!turn.ok && turn.status !== 400) return;
      assert.ok(Object.hasOwn(counts, proof), 'Missing hosted search proof for ' + row.id);
      assert.equal(proof === 'request only', turn.status === 400, 'Wrong search evidence for ' + row.id);
      counts[proof]++;
      if (proof === 'captured') return;
      const { api, id: target, router } = row.t;
      const id = api + '/' + target;
      if (!bindings.has(id)) bindings.set(id, { api, target, router: !!router, paths: new Set() });
      const destination = ref.turns[0].attempts.at(-1);
      const route = row.retry ? 'fallback' : 'primary';
      const aspect = proof === 'provider limitation' ? ' · ' + row.task : '';
      bindings.get(id).paths.add([row.mode, route, destination, proof + aspect].join(' · '));
    },
    bindings, counts,
  };
}

function gatewayResult(ref, row) {
  if (ref.issue) return 'Assertion failed';
  if (ref.gap) return 'Untested · ' + ref.gap;
  const proof = ref.searchProof?.[row.id];
  if (proof === 'request only') return 'Request only · controlled rejection · reply untested';
  return ref.turns
    .map((turn) => {
      if (turn.ok) {
        const outcome = turn.terminal.length ? 'Served with disclosures' : 'Served';
        return proof ? outcome + ' · ' + proof : outcome;
      }
      if (turn.error.code === 'provider_unavailable') return turn.status === 503 ? 'Outage' : 'Interrupted stream';
      if (turn.attempts.length) return 'Response refused';
      return turn.status === 404 ? 'Unavailable' : 'Unsupported';
    })
    .join(' → ');
}
function codes(turns) {
  return turns.map((t) => (t.terminal?.length ? t.terminal.join(', ') : '—')).join(' / ');
}
function evidence({ row, reference: r, results }) {
  const selected = row.member?.deploymentId;
  return {
    id: row.id,
    execution: r.id,
    origin: row.origin,
    selection: row.selection,
    api: row.t.api,
    address: row.t.address,
    target: row.t.id,
    mode: row.mode,
    ...(row.omitPolicy && { sdkPolicy: 'omitted' }),
    form: row.form,
    task: row.task,
    effort: row.effort,
    kind: row.kind,
    depth: row.failures,
    selected,
    providerApi: row.member?.providerApiId,
    outcome: gatewayResult(r, row),
    searchProof: r.searchProof?.[row.id],
    unavailablePredecessor: r.unavailable ?? false,
    turns: r.turns.map((t) => ({
      http: t.status,
      attempts: t.attempts,
      policies: t.policies,
      served: t.served,
      disclosures: t.terminal,
      usage: t.usage,
    })),
    results: Object.fromEntries(
      results.map((check) => [check.language, { status: state(check, r), issues: check.issues }]),
    ),
  };
}
function describe({ row, reference: r, results }) {
  const path = [
    row.kind + (row.kind === 'fallback' ? ' ' + row.failures : ''),
    row.member?.providerApiId,
    row.member?.deploymentId,
  ].filter(Boolean);
  if (r.unavailable) path.push('no eligible predecessor');
  const turns = r.turns.map(
    (t) => t.attempts.map((id, i) => id + ' (' + t.policies[i] + ')').join(' → ') || 'no calls',
  );
  return line([
    row.id,
    r.id === row.id ? 'Own' : r.id,
    row.selection,
    row.form,
    path.join(' · '),
    turns.join(' / ') || '—',
    r.turns.map((t) => t.served ?? '—').join(' / '),
    gatewayResult(r, row),
    codes(r.turns),
    ...results.map((check) => [state(check, r), ...check.issues].join(' · ')),
  ]);
}

export function verifier(root, data, output, filter, drivers = languages) {
  if (!filter) assert.deepEqual(drivers, languages, 'full report requires every SDK');
  const names = drivers.map((l) => ({ typescript: 'TypeScript', python: 'Python', rust: 'Rust' })[l]);
  const search = searchCoverage();
  const totals = outcomes(drivers),
    selections = {},
    chapters = new Map(),
    links = new Map(),
    seen = new Set(),
    expectedFiles = new Set();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { GITHUB_RUN_ID: id, GITHUB_REPOSITORY: repo, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  const run =
    repo && id ? 'https://github.com/' + repo + '/actions/runs/' + id + '/attempts/' + (attempt || '1') : 'local';
  const errors = [];
  const record = (id, error) => {
    if (errors.length < 25) errors.push(id + ' · ' + error);
  };
  let good = 0,
    expected = 0,
    executions = 0;
  mkdirSync(output + '/details');
  const read = (file) => {
    expectedFiles.add(file);
    const text = readFileSync(root + '/' + file, 'utf8');
    assert.ok(text.endsWith('\n'), 'partial ' + file);
    return text
      .trimEnd()
      .split('\n')
      .map((raw) => JSON.parse(raw));
  };
  function chapter(row) {
    const key = [row.t.api, row.t.id, row.mode].join(' · ');
    if (!chapters.has(key)) {
      const path = 'details/' + hash(key) + '.md';
      chapters.set(key, { path, key, n: 0, counts: outcomes(drivers), sections: new Map() });
      writeFileSync(
        output + '/' + path,
        [
          '# ' + key,
          '',
          '[Catalogue parity](../index.md) · ' + head,
          '',
          'Each line is a check. Shared checks name the identical request they ran against. The attempt column includes the effective policy on each attempt. A slash separates turns. A fallback with no eligible predecessor proves the exclusion only.',
          '',
        ].join('\n'),
        { flag: 'wx' },
      );
    }
    return chapters.get(key);
  }
  function publish(rows) {
    const evidenceRows = [],
      differences = [];
    for (const entry of rows) {
      const { row, reference: r, results } = entry;
      const page = chapter(row);
      search.observe(row, r);
      selections[row.selection] = (selections[row.selection] ?? 0) + 1;
      // Primary and fallback attempts can alternate, including across
      // batches. A link must lead to every delivery of exactly its case.
      if (!page.sections.has(row.origin)) {
        const lines = [];
        page.sections.set(row.origin, lines);
        const anchor = 'row-' + hash(row.origin);
        links.set(row.origin, page.path + '#' + anchor);
        lines.push(
          '',
          '## <a id="' + anchor + '"></a>' + row.origin,
          '',
          '| Case ID | Execution | Selection | Delivery | Intended route | Gateway attempts | Served by | Gateway | Disclosures | ' + names.join(' | ') + ' |',
          '|---'.repeat(9 + names.length) + '|',
        );
      }
      for (const check of results) {
        const result = state(check, r);
        page.counts[check.language][result]++;
        totals[check.language][result]++;
        if (check.issues.length) {
          differences.push(row.id + ' · ' + check.language + ' · ' + check.issues.join(', '));
          const quoted = "'" + row.id.replaceAll("'", "'\\''") + "'";
          differences.push('pnpm run parity --catalogue --case ' + quoted + ' --language ' + check.language);
          record(row.id, check.language + ' · ' + check.issues.join(', '));
        }
      }
      if (r.issue) differences.push(row.id + ' · gateway assertion');
      if (r.gap) differences.push(row.id + ' · ' + r.gap);
      page.n++;
      good++;
      evidenceRows.push(JSON.stringify(evidence(entry)));
      page.sections.get(row.origin).push(describe(entry));
    }
    appendFileSync(output + '/results.jsonl', evidenceRows.join('\n') + '\n');
    if (differences.length) appendFileSync(output + '/findings.txt', differences.join('\n') + '\n');
  }
  return {
    batch(index, rows) {
      executions += rows.length;
      try {
        for (const { id } of rows.flatMap(checks)) {
          expected++;
          assert.ok(!seen.has(id), 'duplicate expected ID ' + id);
          seen.add(id);
        }
        const results = { gateway: read(index + '.jsonl') };
        for (const language of drivers) results[language] = read(index + '.' + language + '.jsonl');
        publish(reconcile(rows, results, drivers));
      } catch (error) {
        record(rows[0].id, error.message);
        throw error;
      }
    },
    finish(completed = true) {
      const verifiedAt = new Date().toISOString();
      if (!completed) record('drivers', 'one or more parity drivers failed');
      for (const page of chapters.values()) {
        const sections = [...page.sections.values()].map((lines) => lines.join('\n'));
        appendFileSync(output + '/' + page.path, sections.join('\n') + '\n');
        page.sections.clear();
      }
      for (const file of readdirSync(root)) {
        if (file.endsWith('.jsonl') && !expectedFiles.has(file)) record(file, 'unexpected result file');
      }
      if (!expected || good !== expected) record('inventory', good + ' reconciled out of ' + expected);
      if (filter && (seen.size !== 1 || !seen.has(filter))) record('selection', 'wrong focused SDK case');
      const failed = errors.length || Object.values(totals).some((t) => t.different);
      const untested = Object.values(totals).some((t) => t.untested);
      const status = failed ? 'Failed' : untested ? 'Incomplete' : filter ? 'Focused check passed' : 'Passed';
      const gaps = [...search.bindings.values()];
      const summary = { head, verifiedAt, run, filter, status, expected, reconciled: good, executions, totals, selections,
        unverifiedSearchBindings: gaps.length, searchProof: search.counts, errors };
      const introduction = [
        '# Embedded SDK parity',
        '',
        '**' + status + '** · ' + head + ' · ' + verifiedAt + ' · ' + run,
        '',
        (filter ? 'Focused case ' + filter : 'Deployment baselines, routing paths and capability representatives') +
          ' · ' +
          good +
          ' of ' +
          expected +
          ' checks reconciled across ' + executions + (executions === 1 ? ' execution' : ' executions') + ' per language.',
        '',
        '| Embedded SDK | Matched | Different | Untested |',
        '|---|---:|---:|---:|',
        ...drivers.map((l) => line([l, totals[l].matched, totals[l].different, totals[l].untested])),
        '',
        '| Selection | Cases per SDK |',
        '|---|---:|',
        ...Object.keys(selections).sort().map((key) => line([key, selections[key]])),
        '',
        'Each result covers only the case shown. We select additional capability checks by catalogue behaviour. Other deployments with similar settings receive no result for that check.',
        '',
        'A match proves the observed SDK behaviour agrees with the gateway. It includes correct refusals and does not establish live model compatibility. An absent recording leaves the reply untested even when the requests agree. An unavailable predecessor cannot prove a successful fallback.',
        '',
        ...(gaps.length ? [
          'Hosted search bindings with partial evidence · ' + gaps.length + '. A request-only match checks admission, dispatch and controlled rejection. See [Unverified hosted search](#unverified-hosted-search).',
          '',
        ] : []),
        '[Per-case results](results.jsonl)' + (failed || untested ? ' · [Findings](findings.txt)' : ''),
      ];
      const excluded = data.exclusions.map(({ api, id, reason }) => line([api, id, reason]));
      if (errors.length) appendFileSync(output + '/findings.txt', errors.join('\n') + '\n');
      writeFileSync(
        output + '/index.md',
        [
          ...introduction,
          '',
          '## Results by target',
          '',
          '| Incoming API · target · policy | Cases | ' + names.join(' | ') + ' |',
          '|---|---:' + '|---'.repeat(names.length) + '|',
          ...Array.from(chapters.values(), (page) =>
            line([
              '[' + page.key + '](' + page.path + ')',
              page.n,
              ...drivers.map((l) => {
                const { matched, different, untested } = page.counts[l];
                return [matched + ' matched', different && different + ' different', untested && untested + ' untested']
                  .filter(Boolean)
                  .join(' · ');
              }),
            ]),
          ),
          '',
          ...(gaps.length ? [
            '## Unverified hosted search',
            '',
            'Request only means the provider reply is missing. Controlled replies test translation only. A provider limitation marks the aspect missing from a real recording. A correct refusal before dispatch requires no provider reply.',
            '',
            '| Incoming API | Target | Binding | Policy · route · deployment · evidence |',
            '|---|---|---|---|',
            ...gaps.map(({ api, target, router, paths }) => line([api, target, router ? 'Router' : 'Deployment', [...paths].join('<br>')])),
            '',
          ] : []),
          '## Excluded bindings',
          '',
          '| Incoming API | Target | Reason |',
          '|---|---|---|',
          ...excluded,
          '',
        ].join('\n'),
      );
      writeFileSync(output + '/summary.json', JSON.stringify(summary, null, 2) + '\n');
      writeFileSync(output + '/links.json', JSON.stringify(Object.fromEntries(links)) + '\n');
      console.log(introduction.join('\n'));
      assert.ok(!failed, errors.slice(0, 4).join('\n') || 'mismatches in findings.txt');
      assert.ok(!untested, 'Required provider recordings are missing. See findings.txt.');
    },
  };
}

// The TypeScript side of the attributed read-DTO golden
// (conformance/vectors/user-management/observability-read-dtos.json): the served
// responses parse, keep the rules the golden's negative cases name, and the
// dashboard builds each server-side CSV export byte for byte from its JSON.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import {
  RESERVED_GROUP_LABELS,
  callListCsv,
  parseCallList,
  parseTraceDetail,
  parseTraceList,
  parseUsage,
  parseUsageSeries,
  usageRollupCsv,
  usageSeriesCsv,
} from './client.js';
import type { AttributedUsageRollupResponse, CallListResponse, UsageGroupBy } from './observability-dto.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const VECTOR_PATH = join(HERE, '..', '..', '..', '..', 'conformance', 'vectors', 'user-management', 'observability-read-dtos.json');

interface Case {
  readonly name: string;
  readonly dto: 'AttributedUsageRollupResponse' | 'UsageSeriesResponse' | 'CallListResponse' | 'TraceDetail' | 'AttributedTraceListResponse';
  readonly response: Record<string, unknown>;
}

interface CsvCase {
  readonly name: string;
  readonly json: string;
  readonly contentType: string;
  readonly contentDisposition: string;
  readonly body: string;
}

interface Vectors {
  readonly apiVersion: string;
  readonly csvColumns: { readonly usageRollup: readonly string[]; readonly usageSeries: readonly string[]; readonly callList: readonly string[] };
  readonly reservedGroups: Readonly<Record<string, string>>;
  readonly moneyModes: readonly string[];
  readonly cases: readonly Case[];
  readonly csv: readonly CsvCase[];
  readonly invalid: readonly { readonly name: string }[];
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as Vectors;

function costs(value: unknown, into: unknown[] = []): unknown[] {
  if (Array.isArray(value)) for (const entry of value) costs(entry, into);
  else if (value !== null && typeof value === 'object') {
    for (const [field, entry] of Object.entries(value)) {
      if (field === 'costUsd') into.push(entry);
      else costs(entry, into);
    }
  }
  return into;
}

describe('attributed read-DTO conformance vectors', () => {

  for (const vector of vectors.cases) {
    it(`parses ${vector.name} and keeps the money and directory rules`, () => {
      const money = vector.response['money'];
      assert.ok(typeof money === 'string' && vectors.moneyModes.includes(money), 'every attributed response says how its amounts read');
      const shown = costs(vector.response);
      if (money === 'hidden') assert.deepEqual(shown, [], 'a hidden amount is absent, never 0');
      else assert.ok(shown.length > 0 && shown.every((amount) => typeof amount === 'number' || amount === null));
      const directory = vector.response['directory'] as Record<string, Record<string, unknown>> | undefined;
      for (const names of Object.values(directory ?? {})) {
        for (const id of Object.keys(names)) assert.equal(Object.prototype.hasOwnProperty.call(RESERVED_GROUP_LABELS, id), false, `${id} is a reserved group, not an id`);
      }
      switch (vector.dto) {
        case 'AttributedUsageRollupResponse': {
          const view = parseUsage(vector.response);
          assert.equal(view.money, money);
          assert.ok(view.data.every((row) => row.coverage !== undefined));
          break;
        }
        case 'UsageSeriesResponse': {
          const series = parseUsageSeries(vector.response);
          assert.equal(series.money, money);
          for (const entry of series.series) for (const point of entry.points) assert.ok(series.buckets.includes(point.bucket), 'every point is in a listed bucket');
          break;
        }
        case 'CallListResponse': {
          const calls = parseCallList(vector.response);
          assert.equal(calls.money, money);
          assert.equal(JSON.stringify(vector.response).includes('"message"'), false, 'no call carries an error message');
          break;
        }
        case 'TraceDetail':
          assert.equal(parseTraceDetail(vector.response).money, money);
          break;
        case 'AttributedTraceListResponse':
          assert.equal(parseTraceList(vector.response).money, money);
          break;
      }
    });
  }

  for (const csv of vectors.csv) {
    it(`builds ${csv.name} from its JSON case byte for byte`, () => {
      assert.equal(csv.contentType, 'text/csv; charset=utf-8');
      assert.match(csv.contentDisposition, /^attachment; filename="[a-z0-9][a-z0-9._-]*\.csv"$/);
      const source = vectors.cases.find((entry) => entry.name === csv.json);
      assert.ok(source !== undefined, `${csv.json} is a JSON case`);
      const response = source.response;
      let built: string;
      if (source.dto === 'AttributedUsageRollupResponse') {
        const rollup = response as unknown as AttributedUsageRollupResponse;
        built = usageRollupCsv(rollup.groupBy as UsageGroupBy, rollup.data, rollup.directory);
      } else if (source.dto === 'UsageSeriesResponse') {
        built = usageSeriesCsv(parseUsageSeries(response));
      } else {
        const list = response as unknown as CallListResponse;
        built = callListCsv(list.data, list.directory);
      }
      assert.equal(built, csv.body);
    });
  }
});

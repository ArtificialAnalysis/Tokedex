// Vitest sharding by recorded file times, for the CI jobs that run through
// vitest.durations.config.ts. Vitest's own `--shard` slices the files in
// path-hash order, so slow files can share a shard by chance: four of the
// gateway's slowest once did, and that shard ran a minute behind the others.
// Here each file is dealt slowest first to the shard with the least time so
// far, and each shard starts its slowest files first.
//
// vitest-durations.json records each file's time in milliseconds under its
// project and its path from that project's root, as Vitest's default reporter
// prints them. A file with no record counts as the median recorded time.
// Refresh it from the logs of a CI run in which every shard ran:
//   gh run view <run> --log | node scripts/vitest-shards.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BaseSequencer } from 'vitest/node';

import { isInvokedAsMain } from './invoked-as-main.mjs';

export const DURATIONS = new URL('./vitest-durations.json', import.meta.url);

/** The key a file's time is recorded under: its project, then its path from that project's root. */
export function durationKey(project, path) {
  return `${project} ${path.replaceAll('\\', '/')}`;
}

/** A file's recorded time, or the median recorded time for a file with none. */
export function weigher(files) {
  const recorded = Object.values(files).sort((a, b) => a - b);
  const middle = Math.floor(recorded.length / 2);
  const fallback = recorded.length === 0 ? 1 : recorded.length % 2 === 1 ? recorded[middle] : Math.round((recorded[middle - 1] + recorded[middle]) / 2);
  return (key) => (Object.hasOwn(files, key) ? files[key] : fallback);
}

/**
 * Every shard's items, slowest first onto the shard with the least time so far.
 * Ties go to the lower key, then to the lower shard, so every shard's job
 * computes the same split whatever order the items arrive in.
 */
export function dealShards(items, count, time) {
  const shards = Array.from({ length: count }, () => ({ time: 0, items: [] }));
  const slowestFirst = [...items].sort((a, b) => time(b) - time(a) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const item of slowestFirst) {
    const shard = shards.reduce((least, candidate) => (candidate.time < least.time ? candidate : least));
    shard.items.push(item);
    shard.time += time(item);
  }
  return shards.map((shard) => shard.items);
}

const FILE_LINE = /[✓×↓]\s+\|?(\S+?)\|?\s+(\S+\.test\.[cm]?[jt]sx?)\s+\(\d+ tests?[^)]*\)\s+(\d+)ms\s*$/u;

/**
 * File times from Vitest default-reporter output, one line per file such as
 * `✓ @scope/name src/a.test.ts (3 tests) 1234ms`, whatever precedes it on the
 * line (a job log's timestamp). Colour codes are dropped, whether raw or written
 * out as `^[` as `gh run view --log` does. A file reported more than once keeps
 * its longest time.
 */
export function parseDurations(text) {
  const files = {};
  for (const line of text.replaceAll(/(?:\u001b|\^\[)\[[0-9;]*m/gu, '').split('\n')) {
    const match = FILE_LINE.exec(line);
    if (match === null) continue;
    const key = durationKey(match[1], match[2]);
    files[key] = Math.max(files[key] ?? 0, Number(match[3]));
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function readDurations(path = DURATIONS) {
  return JSON.parse(readFileSync(path, 'utf8')).files;
}

/** The sequencer vitest.durations.config.ts sets. */
export class DurationSequencer extends BaseSequencer {
  #weight;

  constructor(ctx, durations = DURATIONS) {
    super(ctx);
    this.#weight = weigher(readDurations(durations));
  }

  time(spec) {
    return this.#weight(durationKey(spec.project.name, relative(spec.project.config.root, spec.moduleId)));
  }

  async shard(files) {
    const { index, count } = this.ctx.config.shard;
    const items = files.map((spec) => ({ key: durationKey(spec.project.name, relative(spec.project.config.root, spec.moduleId)), spec }));
    return dealShards(items, count, ({ spec }) => this.time(spec))[index - 1].map(({ spec }) => spec);
  }

  async sort(files) {
    const sorted = await super.sort(files);
    const position = new Map(sorted.map((spec, index) => [spec, index]));
    return sorted.sort((a, b) =>
      a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder ||
      this.time(b) - this.time(a) ||
      position.get(a) - position.get(b));
  }
}

if (isInvokedAsMain(import.meta.url)) {
  const usage = 'usage: gh run view <run> --log | node scripts/vitest-shards.mjs [output.json]';
  if (process.argv.length > 3) throw new Error(usage);
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const files = parseDurations(text);
  const count = Object.keys(files).length;
  if (count === 0) throw new Error(`no Vitest file lines on stdin\n${usage}`);
  const output = process.argv[2] ?? fileURLToPath(DURATIONS);
  writeFileSync(output, `${JSON.stringify({ files }, null, 2)}\n`);
  console.log(`recorded ${count} file times in ${relative(process.cwd(), output)}`);
}

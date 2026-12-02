import { BaseSequencer, type TestSpecification } from 'vitest/node';

/** scripts/vitest-durations.json. */
export const DURATIONS: URL;
/** The key a file's time is recorded under: its project, then its path from that project's root. */
export function durationKey(project: string, path: string): string;
/** A file's recorded time, or the median recorded time for a file with none. */
export function weigher(files: Readonly<Record<string, number>>): (key: string) => number;
/** Every shard's items, slowest first onto the shard with the least time so far. */
export function dealShards<Item extends { readonly key: string }>(items: readonly Item[], count: number, time: (item: Item) => number): Item[][];
/** File times from Vitest default-reporter output. */
export function parseDurations(text: string): Record<string, number>;
export function readDurations(path?: URL | string): Record<string, number>;
/** The sequencer vitest.durations.config.ts sets. */
export class DurationSequencer extends BaseSequencer {
  constructor(ctx: ConstructorParameters<typeof BaseSequencer>[0], durations?: URL | string);
  time(spec: TestSpecification): number;
}

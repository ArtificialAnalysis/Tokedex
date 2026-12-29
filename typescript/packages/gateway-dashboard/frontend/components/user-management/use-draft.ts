import { useLayoutEffect, useState } from 'react';

/** Values a form holds compare by what they say: a list or a budget read again is a new object. */
const same = (left: unknown, right: unknown) => left === right || JSON.stringify(left) === JSON.stringify(right);

/**
 * A list once it is read again: an entry added, taken out or changed since
 * `from` stays so, and the rest is as just read. An entry changed here and
 * since taken out elsewhere goes. `keyOf` says which entry is which, for a
 * list of more than names.
 */
export function keepListEdits<T>(shown: readonly T[], from: readonly T[], read: readonly T[], keyOf: (entry: T) => unknown = (entry) => entry): readonly T[] {
  const entryOf = (list: readonly T[], entry: T) => list.find((other) => keyOf(other) === keyOf(entry));
  const kept = read.flatMap((entry) => {
    const mine = entryOf(shown, entry);
    return same(mine, entryOf(from, entry)) ? [entry] : mine === undefined ? [] : [mine];
  });
  return [...kept, ...shown.filter((entry) => entryOf(from, entry) === undefined && entryOf(read, entry) === undefined)];
}

/** Whether a field holds a list of names or numbers, which is merged entry by entry; anything else is kept or replaced whole. */
const names = (value: unknown): value is readonly (string | number)[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string' || typeof entry === 'number');

/**
 * What a form shows once what it edits is read again: a field changed since
 * `from`, the last value read or saved, keeps the person's edit, and every
 * other field takes the value just read. A list of names keeps what was added
 * to it and taken out of it, so an edit never undoes someone else's.
 */
export function keepEdits<T extends object>(shown: T, from: T, read: T): T {
  const kept = (Object.keys(read) as (keyof T)[])
    .filter((field) => !same(shown[field], from[field]))
    .map((field) => {
      const [mine, before, now] = [shown[field], from[field], read[field]] as const;
      return [field, names(mine) && names(before) && names(now) ? keepListEdits(mine, before, now) : mine] as const;
    });
  return { ...read, ...(Object.fromEntries(kept) as Partial<T>) };
}

/**
 * A form's fields, filled from `read` (null until it is) and kept up to date
 * with it, without undoing what the person is typing. Give the form a `key`
 * when it can move to another record, so an edit never moves with it. A form
 * that can be filled in before anything is read shows `start` until then, and
 * one whose lists hold more than names merges them itself (`keep`).
 */
export function useDraft<T extends object>(read: T | null, { start = null, keep = keepEdits }: { readonly start?: T | null; readonly keep?: (shown: T, from: T, read: T) => T } = {}): {
  readonly value: T | null;
  change(fields: Partial<T>): void;
  /** Those edits were saved, as they were sent: the next read replaces them, unless they are edited again. */
  saved(fields: Partial<T>): void;
} {
  const [form, setForm] = useState<{ readonly shown: T; readonly from: T } | null>(() => start && { shown: start, from: start });
  // A layout effect, so the fields are filled before they can be used: an edit
  // begun in an empty field, or in one about to be filled, would be overwritten.
  useLayoutEffect(() => {
    if (read !== null) setForm((current) => ({ shown: current === null ? read : keep(current.shown, current.from, read), from: read }));
  }, [read]);
  return {
    value: form?.shown ?? null,
    change: (fields) => setForm((current) => current && { ...current, shown: { ...current.shown, ...fields } }),
    saved: (fields) => setForm((current) => current && { ...current, from: { ...current.from, ...fields } }),
  };
}

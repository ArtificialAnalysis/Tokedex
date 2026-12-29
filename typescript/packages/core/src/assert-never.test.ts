import assert from 'node:assert/strict';
import { Console } from 'node:console';
import { Writable } from 'node:stream';
import { format, inspect } from 'node:util';
import { test } from 'vitest';

import { assertNever, UnreachableError } from './assert-never.js';

type Shape = 'circle' | 'square' | 'triangle';

test('a case nobody handled does not compile, and throws the value at run time', () => {
  const sides = (shape: Shape): number => {
    switch (shape) {
      case 'circle': return 0;
      case 'square': return 4;
      // @ts-expect-error triangle is not handled
      default: return assertNever(shape);
    }
  };
  assert.equal(sides('square'), 4);
  assert.throws(() => sides('triangle'), (error) => error instanceof UnreachableError && error.name === 'UnreachableError'
    && error.value === 'triangle' && error.message === 'Unhandled value (string)');
});

test('the message says what kind of value it was', () => {
  const kinds: [value: unknown, message: string][] = [
    [undefined, 'undefined'], [null, 'null'], [7, 'number'], ['circle', 'string'], [['circle'], 'array'], [{ type: 'circle' }, 'object'],
  ];
  for (const [value, message] of kinds) assert.equal(new UnreachableError(value).message, `Unhandled value (${message})`);
  assert.equal(new UnreachableError('circle', 'Unsupported shape').message, 'Unsupported shape (string)');
});

test('a logged error shows nothing of the value it carries', () => {
  const secret = 'fixture-secret';
  for (const value of [secret, [secret], { [secret]: 1 }, { filter: { apiKey: secret } }, { type: secret }, { kind: { apiKey: secret } }]) {
    const error = new UnreachableError(value);
    assert.equal(error.value, value);
    const logged: string[] = [];
    new Console(new Writable({ write(chunk, _encoding, done) { logged.push(String(chunk)); done(); } })).log(error, { error });
    for (const text of [...logged, inspect(error, { depth: null, showHidden: true }), format(error), JSON.stringify(error), JSON.stringify({ ...error }), String(error), error.stack ?? '']) {
      assert.ok(!text.includes(secret), text);
    }
    assert.equal(logged.length, 1);
  }
});

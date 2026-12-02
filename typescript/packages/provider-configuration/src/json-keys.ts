const lineOf = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/**
 * The offset of the quote that closes the JSON string opening at `open`. A JSON
 * string ends on its own line, so reaching a raw newline or the end of the text
 * first, a trailing lone backslash included, is refused rather than scanned past.
 */
export function jsonStringEnd(text: string, open: number): number {
  let index = open + 1;
  while (text[index] !== '"') {
    if (index >= text.length || text[index] === '\n' || (text[index] === '\\' && text[index + 1] === '\n')) throw new Error(`line ${lineOf(text, open)}: unterminated string`);
    index += text[index] === '\\' ? 2 : 1;
  }
  return index;
}

/**
 * The offset of the newline that ends the `//` comment opening at `slash`, or the
 * end of the text. Any other `/`, such as a block comment or a lone slash, is refused.
 */
export function lineCommentEnd(text: string, slash: number): number {
  if (text[slash + 1] !== '/') throw new Error(`line ${lineOf(text, slash)}: only // line comments are allowed`);
  const end = text.indexOf('\n', slash);
  return end === -1 ? text.length : end;
}

interface OpenContainer {
  readonly path: string;
  readonly keys: Set<string> | undefined;
  index: number;
  key: string | undefined;
  expectingKey: boolean;
}

/**
 * The dotted path of every key that repeats, once decoded, within one object of
 * `json`. JSON.parse keeps the last of them silently, while a text scan finds
 * the first, so a document with any is refused outright. Malformed text, such as
 * an unterminated string or an unclosed object, is refused with its line.
 */
export function repeatedJsonKeys(json: string): readonly string[] {
  const repeated: string[] = [];
  const open: OpenContainer[] = [];
  const childPath = (parent: OpenContainer | undefined): string => {
    if (parent === undefined) return '';
    const step = parent.keys === undefined ? `[${parent.index}]` : `${parent.path === '' ? '' : '.'}${parent.key}`;
    return `${parent.path}${step}`;
  };
  for (let index = 0; index < json.length; index += 1) {
    const character = json[index]!;
    const top = open.at(-1);
    if (character === '"') {
      const end = jsonStringEnd(json, index);
      if (top?.keys !== undefined && top.expectingKey) {
        const key = JSON.parse(json.slice(index, end + 1)) as string;
        if (top.keys.has(key)) repeated.push(`${top.path === '' ? '' : `${top.path}.`}${key}`);
        top.keys.add(key);
        top.key = key;
        top.expectingKey = false;
      }
      index = end;
    } else if (character === '/') {
      index = lineCommentEnd(json, index) - 1;
    } else if (character === '{' || character === '[') {
      open.push({ path: childPath(top), keys: character === '{' ? new Set() : undefined, index: 0, key: undefined, expectingKey: character === '{' });
    } else if (character === '}' || character === ']') {
      if (open.pop() === undefined) throw new Error(`line ${lineOf(json, index)}: ${character} closes nothing`);
    } else if (character === ',' && top !== undefined) {
      if (top.keys === undefined) top.index += 1;
      else top.expectingKey = true;
    }
  }
  if (open.length > 0) throw new Error(`line ${lineOf(json, json.length)}: ${open.length} object or array left open`);
  return repeated;
}

/**
 * Evidence text with its escapes undone, so a slot value is found however it
 * was written: percent-encoded (per character or not), as `\u`/`\x` escapes or
 * HTML character references, nested up to three times, in any case.
 */
function decodedEvidence(text: string): string {
  let current = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current
      .replace(/%([0-9a-f]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\u([0-9a-f]{4})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\x([0-9a-f]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/&#x([0-9a-f]{1,6});/giu, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
      .replace(/&#([0-9]{1,7});/gu, (_match, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)));
    if (next === current) break;
    current = next;
  }
  return current.toLowerCase();
}

/** Whether evidence text holds any of the values, in any encoding `decodedEvidence` undoes. */
function holdsSlotValue(text: string, values: readonly string[]): boolean {
  const forms = values.filter((value) => value !== "").map((value) => value.toLowerCase());
  if (forms.length === 0) return false;
  const decoded = decodedEvidence(text);
  return forms.some((form) => decoded.includes(form));
}

export { decodedEvidence, holdsSlotValue };

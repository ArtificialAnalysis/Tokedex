import assert from 'node:assert/strict';
import { generatedClockFields } from './compare.mjs';

/** Preserve provider identities; normalize only identities and clocks minted by the host. */
export function normalizeNative(value, dialect, fixtures) {
  const supplied = new Set();
  const collect = (node) => {
    if (typeof node === 'string') supplied.add(node);
    else if (Array.isArray(node)) node.forEach(collect);
    else if (node && typeof node === 'object') Object.values(node).forEach(collect);
  };
  for (const fixture of fixtures) {
    collect(fixture.json);
    for (const line of (fixture.text ?? '').split('\n').filter((line) => line.startsWith('data:'))) {
      try { collect(JSON.parse(line.slice(5))); } catch { /* Terminal markers carry no identity. */ }
    }
  }
  const clocks = generatedClockFields(dialect, fixtures).map((key) => key === 'createdAt' ? 'created_at' : 'completed_at');
  const identities = new Map();
  const visit = (node) => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => {
      if (['id', 'item_id', 'response_id', 'call_id', 'tool_use_id'].includes(key) && typeof child === 'string' && !supplied.has(child)) {
        assert.ok(child.length, 'generated public identities must be nonempty');
        if (!identities.has(child)) identities.set(child, `$identity-${identities.size}`);
        // This reserved namespace determines whether a Responses reasoning item can be replayed.
        const routerReasoning = key === 'id' && node.type === 'reasoning' && /^rs_tokedex_[0-9a-f]{32}$/u.test(child);
        return [key, routerReasoning ? `router-reasoning:${identities.get(child)}` : identities.get(child)];
      }
      if ((node.object === 'response' && clocks.includes(key)) || (node.object?.startsWith('chat.completion') && key === 'created')) {
        assert.equal(typeof child, 'number');
        return [key, '$clock'];
      }
      return [key, visit(child)];
    }));
  };
  return visit(value);
}

/** Transport credentials never enter the differential report. */
export function nativeRequest({ method, url, body, headers, headerNames }) {
  // HTTP client defaults are not provider authentication or dialect controls.
  const transportDefaults = new Set(['accept', 'accept-encoding', 'connection', 'content-length', 'host', 'user-agent']);
  return { method, url, body, headers, headerNames: headerNames.filter((name) => !transportDefaults.has(name)).sort() };
}

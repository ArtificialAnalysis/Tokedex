/** Classify before the scrubbed diagnostic preview is cut. Never retain provider text here. */
export function notFoundTarget(text: string, model: string): 'model' | 'unspecified' | 'other' {
  if (new TextEncoder().encode(text).length > 64 * 1024) return 'other';
  const first = text.trimStart()[0];
  if (first !== '{' && first !== '[' && first !== '"') return 'unspecified';
  let body: unknown;
  try { body = JSON.parse(text); } catch { return 'other'; }
  // Vertex Chat wraps the error in an array.
  const root: unknown = Array.isArray(body) ? body[0] : body;
  if (!root || typeof root !== 'object') return 'unspecified';
  let target: 'model' | 'unspecified' = 'unspecified';
  for (const item of [root, (root as Record<string, unknown>)['error']]) {
    if (!item || typeof item !== 'object') continue;
    const error = item as Record<string, unknown>;
    if (error['param'] != null && error['param'] !== 'model') return 'other';
    if (error['param'] === 'model') target = 'model';
    for (const key of ['route', 'path', 'endpoint']) {
      if (typeof error[key] === 'string' && error[key]) return 'other';
    }
    for (const key of ['model', 'model_id']) {
      const id = error[key];
      if (typeof id !== 'string' || !id) continue;
      if (id !== model) return 'other';
      target = 'model';
    }
    for (const key of ['code', 'error_code', 'type', 'reason', 'status']) {
      const value = error[key];
      if (typeof value !== 'string') continue;
      const code = value.toLowerCase();
      if (code === 'route_not_found' || code === 'path_not_found') return 'other';
      if (code === 'model_not_found') target = 'model';
    }
  }
  return target;
}

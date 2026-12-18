import { routerFormats, type RouterChoice, type RouterMember } from './model-group-setup.js';

export function optimaRouter(text: string, choices: readonly RouterChoice[]): { members: RouterMember[] } | { error: string } {
  const invalid = { error: 'Paste a router configuration copied from an Optima report.' };
  if (text.length > 4096) return invalid;
  let draft: unknown;
  try {
    draft = JSON.parse(text);
  } catch {
    return invalid;
  }
  if (typeof draft !== 'object' || draft === null || !('source' in draft) || draft.source !== 'optima'
    || !('strategy' in draft) || draft.strategy !== 'ordered' || !('models' in draft) || !Array.isArray(draft.models)) return invalid;
  const ids: unknown[] = draft.models;
  if (ids.length < 2 || ids.length > 3 || new Set(ids).size !== ids.length
    || ids.some((id) => typeof id !== 'string' || !id || id.length > 256)) return invalid;

  const members: RouterMember[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const choice = choices.find((item) => item.modelId === id && item.custom === undefined);
    if (choice === undefined) missing.push(String(id));
    else members.push({ ...choice, known: true });
  }
  if (missing.length) return { error: `Unavailable here: ${missing.join(', ')}. Check your provider keys and enabled models, or add models manually.` };
  if (routerFormats(members).shared.length === 0) return { error: 'These models share no API format. Add compatible models manually.' };
  return { members };
}

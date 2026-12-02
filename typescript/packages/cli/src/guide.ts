import { readFile } from 'node:fs/promises';
import { CliError } from './errors.js';
import type { ParsedCommand } from './parser.js';

export async function guide(parsed: ParsedCommand): Promise<Record<string, unknown>> {
  const topic = parsed.arguments[0] ?? 'for-agents';
  try {
    const snapshot = JSON.parse(await readFile(new URL('../generated/guide.json', import.meta.url), 'utf8')) as {
      schemaVersion: string; guides: Record<string, { url: string; content: string }>;
    };
    if (snapshot.schemaVersion !== 'tokedex.cli-guide.v1') throw new Error('Invalid guide version');
    const selected = snapshot.guides[topic];
    if (!selected || typeof selected.url !== 'string' || typeof selected.content !== 'string') throw new Error('Missing bundled guide');
    return { topic, url: selected.url, content: selected.content };
  } catch {
    throw new CliError(7, 'GUIDE_UNAVAILABLE', 'The built-in guide is missing or invalid.',
      'Reinstall the complete CLI package. Guide content is bundled at build time and never fetched at runtime.');
  }
}

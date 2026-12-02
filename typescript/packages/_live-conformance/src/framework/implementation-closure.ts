import {
  canonicalJson,
  contentDigest,
  type JsonValue,
} from '@tokedex/provider-configuration';
import * as z from 'zod';
import { ContentDigestSchema } from './types.js';

export const ImplementationClosureEntrySchema = z.strictObject({
  repoRelativePath: z.string().min(1).max(512).superRefine((path, context) => {
    const segments = path.split('/');
    if (
      path.startsWith('/') ||
      path.includes('\\') ||
      /[\u0000-\u001f\u007f]/u.test(path) ||
      !/^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/u.test(path) ||
      segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      context.addIssue({ code: 'custom', message: 'Implementation closure path must be safe and repo-relative' });
    }
  }),
  contentDigest: ContentDigestSchema,
});

export type ImplementationClosureEntry = z.infer<typeof ImplementationClosureEntrySchema>;

export function implementationClosureDigest(entriesInput: readonly ImplementationClosureEntry[]): string {
  const entries = z.array(ImplementationClosureEntrySchema).min(1).parse(entriesInput);
  entries.sort((left, right) => left.repoRelativePath < right.repoRelativePath
    ? -1
    : left.repoRelativePath > right.repoRelativePath ? 1 : 0);
  if (new Set(entries.map((entry) => entry.repoRelativePath)).size !== entries.length) {
    throw new Error('Duplicate implementation closure path');
  }
  canonicalJson(entries as unknown as JsonValue);
  return contentDigest('live-conformance-implementation-closure.v1', { entries });
}

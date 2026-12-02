import { readFileSync } from 'node:fs';

import stripJsonComments from 'strip-json-comments';
import type * as z from 'zod';

import { EncodedCompiledSectionSchema } from './catalogue-file.js';
import {
  AdapterRegistrySnapshotSchema,
  BehaviorContractRegistrySnapshotSchema,
  CatalogueArtifactSchema,
  CompiledProviderConfigurationSchema,
  ModelGroupStrategyRegistrySnapshotSchema,
  ProjectionContractRegistrySnapshotSchema,
  RoutingStrategyRegistrySnapshotSchema,
  TenantConfigurationSchema,
} from './schemas.js';
import { testArtifact } from './catalogue-file.fixtures.js';
import { ModelMetadataArtifactSchema } from './model-metadata.js';
import { jsonStringEnd, lineCommentEnd, repeatedJsonKeys } from './json-keys.js';

export const EXAMPLES_DIRECTORY = new URL('../examples/', import.meta.url);
export const FIELD_GUIDE = 'catalogue.v1-field-guide.md';
/** The one annotated example: the generated catalogue file, section by section. */
export const ANNOTATED_EXAMPLE = 'compiled.annotated.v1.jsonc';
// The examples excerpt the test catalogue, so a production refresh never moves them.
const TEST_CATALOGUE = new URL('../../../catalogue/test/expected/compiled.v1.json', import.meta.url);

export interface AnnotatedSection {
  /** Dotted path of the section in the catalogue file and in the annotated example. */
  readonly section: string;
  /** The historical file name `testArtifact` reads the section by. */
  readonly generated: string;
  /** Heading of the field-guide section that must account for this section's paths. */
  readonly guideHeading: string;
  readonly schema: z.ZodType;
  /** The compiled section only: the hydrated document readers get, which the guide also explains. */
  readonly hydratedSchema?: z.ZodType;
  readonly digestDomain: string;
}

export const ANNOTATED_SECTIONS: readonly AnnotatedSection[] = [
  {
    section: 'compiled',
    generated: 'compiled.v1.json',
    guideHeading: '## The compiled plan',
    schema: EncodedCompiledSectionSchema,
    hydratedSchema: CompiledProviderConfigurationSchema,
    digestDomain: 'compiled-provider-configuration.v1',
  },
  {
    section: 'registries.adapter',
    generated: 'adapter-registry.v1.json',
    guideHeading: '## The adapter registry',
    schema: AdapterRegistrySnapshotSchema,
    digestDomain: 'adapter-registry-snapshot.v1',
  },
  {
    section: 'registries.behaviorContract',
    generated: 'behavior-contract-registry.v1.json',
    guideHeading: '## The behavior contract registry',
    schema: BehaviorContractRegistrySnapshotSchema,
    digestDomain: 'behavior-contract-registry-snapshot.v1',
  },
  {
    section: 'registries.projectionContract',
    generated: 'projection-contract-registry.v1.json',
    guideHeading: '## The projection contract registry',
    schema: ProjectionContractRegistrySnapshotSchema,
    digestDomain: 'projection-contract-registry-snapshot.v1',
  },
  {
    section: 'registries.routingStrategy',
    generated: 'routing-strategy-registry.v1.json',
    guideHeading: '## The routing strategy registry',
    schema: RoutingStrategyRegistrySnapshotSchema,
    digestDomain: 'routing-strategy-registry-snapshot.v1',
  },
  {
    section: 'registries.modelGroupStrategy',
    generated: 'model-group-strategy-registry.v1.json',
    guideHeading: '## The ModelGroup strategy registry',
    schema: ModelGroupStrategyRegistrySnapshotSchema,
    digestDomain: 'model-group-strategy-registry-snapshot.v1',
  },
  {
    section: 'modelMetadata',
    generated: 'model-metadata.v1.json',
    guideHeading: '## The model metadata',
    schema: ModelMetadataArtifactSchema,
    digestDomain: 'model-metadata.v3',
  },
  {
    section: 'authoring.catalogue',
    generated: 'catalogue.v1.json',
    guideHeading: '## The catalogue',
    schema: CatalogueArtifactSchema,
    digestDomain: 'catalogue.v1',
  },
  {
    section: 'authoring.tenantConfiguration',
    generated: 'tenant.v1.json',
    guideHeading: '## The tenant configuration',
    schema: TenantConfigurationSchema,
    digestDomain: 'tenant-configuration.v1',
  },
];

export function sectionOf(file: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (schemaObject(value)?.[key]), file);
}

/** The whole test catalogue file the example excerpts, as stored. */
export function readExcerptedCatalogueFile(): unknown {
  return JSON.parse(readFileSync(TEST_CATALOGUE, 'utf8'));
}

/** One section as the generated catalogue file stores it; `compiled` is the encoded section. */
export function readStoredSection(path: string): unknown {
  return sectionOf(readExcerptedCatalogueFile(), path);
}

function schemaObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

/** Field paths a JSON Schema declares, with every array collapsed to `[]`. */
export function collectSchemaPaths(schema: unknown, prefix = '', paths = new Set<string>()): Set<string> {
  const object = schemaObject(schema);
  if (object === undefined) return paths;
  const properties = schemaObject(object['properties']);
  if (properties !== undefined) {
    for (const [name, child] of Object.entries(properties)) {
      const path = prefix === '' ? name : `${prefix}.${name}`;
      paths.add(path);
      collectSchemaPaths(child, path, paths);
    }
  }
  if (schemaObject(object['additionalProperties']) !== undefined || object['additionalProperties'] === true) {
    const path = `${prefix}{}`;
    paths.add(path);
    collectSchemaPaths(object['additionalProperties'], path, paths);
  }
  if (object['items'] !== undefined) collectSchemaPaths(object['items'], `${prefix}[]`, paths);
  for (const variants of [object['anyOf'], object['oneOf']]) {
    if (Array.isArray(variants)) for (const variant of variants) collectSchemaPaths(variant, prefix, paths);
  }
  return paths;
}

/** Field paths a JSON value occupies, with schema-declared records collapsed to `{}`. */
export function collectValuePaths(value: unknown, prefix = '', paths = new Set<string>(), schema?: unknown): Set<string> {
  const variants = schemaVariants(schema);
  if (Array.isArray(value)) {
    const items = variants.flatMap((variant) => variant['items'] === undefined ? [] : [variant['items']]);
    for (const entry of value) collectValuePaths(entry, `${prefix}[]`, paths, items.length === 0 ? undefined : { anyOf: items });
    return paths;
  }
  const object = schemaObject(value);
  if (object === undefined) return paths;
  // A schema's unconstrained JSON value has no fixed field names to cover.
  if (schema !== undefined && variants.every((variant) => Object.keys(variant).length === 0)) return paths;
  for (const [name, child] of Object.entries(object)) {
    const properties = variants.flatMap((variant) => {
      const properties = schemaObject(variant['properties']);
      return properties !== undefined && Object.hasOwn(properties, name) ? [properties[name]] : [];
    });
    const records = properties.length === 0 ? variants.flatMap((variant) => schemaObject(variant['additionalProperties']) === undefined && variant['additionalProperties'] !== true ? [] : [variant['additionalProperties'] === true ? {} : variant['additionalProperties']]) : [];
    const path = records.length > 0 ? `${prefix}{}` : prefix === '' ? name : `${prefix}.${name}`;
    paths.add(path);
    const children = properties.length > 0 ? properties : records;
    collectValuePaths(child, path, paths, children.length === 0 ? undefined : { anyOf: children });
  }
  return paths;
}

function schemaVariants(schema: unknown): Readonly<Record<string, unknown>>[] {
  const object = schemaObject(schema);
  if (object === undefined) return [];
  const union = (variant: Readonly<Record<string, unknown>>): unknown[] | undefined =>
    Array.isArray(variant['anyOf']) ? variant['anyOf'] : Array.isArray(variant['oneOf']) ? variant['oneOf'] : undefined;
  return [object, ...(union(object)?.flatMap(schemaVariants) ?? [])].filter((variant) => union(variant) === undefined);
}

/** One section of the generated test catalogue as readers get it (hydrated), by its historical file name. */
export function readGenerated(name: string): unknown {
  return testArtifact(name);
}

export function readAnnotatedExampleText(): string {
  return readFileSync(new URL(ANNOTATED_EXAMPLE, EXAMPLES_DIRECTORY), 'utf8');
}

// A sealed digest in any case, with or without its sha256: prefix.
const DIGEST = /[0-9a-f]{64}/iu;

/**
 * Every `//` comment that quotes a digest, as `line N`. A seal copied into a
 * comment goes stale when its section is resealed, because only the section's
 * own value is rewritten.
 */
export function digestsInComments(text: string): string[] {
  const found: string[] = [];
  let line = 1;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === '\n') line += 1;
    else if (character === '"') index = jsonStringEnd(text, index);
    else if (character === '/') {
      const end = lineCommentEnd(text, index);
      if (DIGEST.test(text.slice(index, end))) found.push(`line ${line}`);
      index = end - 1;
    }
  }
  return found;
}

/** Whether prose quotes a digest, which no reseal would ever update. */
export const quotesDigest = (prose: string): boolean => DIGEST.test(prose);

export interface AnnotatedProperty {
  readonly path: string;
  readonly line: number;
  readonly offset: number;
  readonly comment?: string;
}

/** First occurrence per property path; array indices collapse to [] so repeated entries share an explanation. */
export function annotatedProperties(text: string, firstOnly = true): readonly AnnotatedProperty[] {
  JSON.parse(stripJsonComments(text));
  const lines = [0, ...[...text.matchAll(/\n/gu)].map((match) => match.index + 1)];
  const lineAt = (offset: number): number => {
    let low = 0; let high = lines.length;
    while (low + 1 < high) { const middle = (low + high) >>> 1; if (lines[middle]! <= offset) low = middle; else high = middle; }
    return low + 1;
  };
  const tokens = [...text.matchAll(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}\[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/gu)]
    .map((match) => ({ text: match[0], start: match.index, end: match.index + match[0].length, comment: match[0].startsWith('//') || match[0].startsWith('/*') }));
  type Property = { path: string; line: number; offset: number; valueStart: number; valueEnd: number; comment?: string };
  const properties: Property[] = [];
  let index = 0;
  const skip = () => { while (tokens[index]?.comment) index += 1; };
  const explanation = (comment: string) => comment.replace(/^\/\/|^\/\*|\*\/$/gu, '').replace(/^\s*\*\s?/gmu, '').trim();
  const parse = (path: string): void => {
    skip(); const token = tokens[index++]!;
    if (token.text === '[') {
      skip();
      while (tokens[index]?.text !== ']') { parse(`${path}[]`); skip(); if (tokens[index]?.text !== ',') break; index += 1; }
      index += 1;
    } else if (token.text === '{') {
      skip();
      while (tokens[index]?.text !== '}') {
        const keyIndex = index; const key = tokens[index++]!;
        const propertyPath = path === '' ? JSON.parse(key.text) as string : `${path}.${JSON.parse(key.text) as string}`;
        skip(); index += 1; skip();
        const property: Property = { path: propertyPath, line: lineAt(key.start), offset: key.start, valueStart: tokens[index]!.start, valueEnd: 0 };
        properties.push(property); parse(propertyPath); property.valueEnd = tokens[index - 1]!.end;
        const leading: string[] = [];
        let nextLine = property.line;
        for (let previous = keyIndex - 1; previous >= 0; previous -= 1) {
          const comment = tokens[previous]!;
          if (!comment.comment || lineAt(comment.end) + 1 < nextLine || text.slice(lines[lineAt(comment.start) - 1]!, comment.start).trim() !== '') break;
          leading.unshift(explanation(comment.text)); nextLine = lineAt(comment.start);
        }
        if (leading.some((part) => part !== '')) property.comment = leading.join('\n').trim();
        skip(); if (tokens[index]?.text !== ',') break; index += 1; skip();
      }
      index += 1;
    }
  };
  parse('');
  for (const token of tokens.filter((token) => token.comment && explanation(token.text) !== '')) {
    // A trailing comment belongs to the nearest completed property, or to the
    // container just opened before it; it cannot document siblings on one line.
    const candidates = properties.filter((property) => property.line === lineAt(token.start)
      && (property.valueEnd <= token.start || property.valueStart < token.start && /^[{[]\s*$/u.test(text.slice(property.valueStart, token.start))));
    const property = candidates.sort((a, b) => Math.min(b.valueEnd, token.start) - Math.min(a.valueEnd, token.start) || b.offset - a.offset)[0];
    if (property !== undefined) property.comment = [property.comment, explanation(token.text)].filter(Boolean).join('\n');
  }
  if (!firstOnly) return properties;
  const first = new Map<string, AnnotatedProperty>();
  for (const property of properties) if (!first.has(property.path)) first.set(property.path, property);
  return [...first.values()];
}

export function assertAnnotatedPropertyComments(text: string): void {
  const missing = annotatedProperties(text).filter((property) => property.comment === undefined);
  if (missing.length > 0) throw new Error(`Annotated properties need explanatory comments:\n${missing.map(({ path, line }) => `  ${path} (line ${line})`).join('\n')}`);
}

export function readAnnotatedExample(name = ANNOTATED_EXAMPLE): unknown {
  const json = stripJsonComments(readFileSync(new URL(name, EXAMPLES_DIRECTORY), 'utf8'));
  const repeated = repeatedJsonKeys(json);
  if (repeated.length > 0) throw new Error(`${name} repeats a key within one object: ${repeated.join(', ')}`);
  return JSON.parse(json);
}

export function readFieldGuide(): string {
  return readFileSync(new URL(FIELD_GUIDE, EXAMPLES_DIRECTORY), 'utf8');
}

/**
 * The guide slice a heading owns: everything up to the next `##` heading, so a
 * path documented for one artifact never satisfies another artifact's coverage.
 */
export function fieldGuideSection(guide: string, heading: string): string {
  const start = guide.indexOf(`\n${heading}\n`);
  if (start < 0) throw new Error(`Field guide has no section ${heading}`);
  const body = guide.slice(start + heading.length + 2);
  const end = body.indexOf('\n## ');
  return end < 0 ? body : body.slice(0, end);
}

/** The path table of a section; prose subsections below it are not path rows. */
export function fieldGuidePathRows(section: string): readonly string[] {
  const end = section.indexOf('\n### ');
  const table = end < 0 ? section : section.slice(0, end);
  return [...table.matchAll(/^\| `([^`]+)` \|/gmu)].map((match) => match[1] ?? '');
}

export function describePaths(label: string, paths: readonly string[]): string {
  return `${label}:\n  ${paths.join('\n  ')}`;
}

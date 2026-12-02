import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'vitest';
import ts from '../../typescript/node_modules/typescript/lib/typescript.js';
import * as sdk from '../../typescript/packages/sdk/dist/index.js';

// Native proof may replace these reviewed deferrals. A new deferred variant is
// a gate change, never an automatic escape from cross-language evidence.
const DEFERRED_OPTION_VARIANTS = [
  'compiled-composition/custom-explicit-native-protocols',
  'compiled-composition/custom-messages-authority',
  'compiled-composition/custom-stateless-responses',
];
const readInventory = async () => JSON.parse(await readFile(new URL('../../conformance/sdk-runtime/export-contract.v1.json', import.meta.url), 'utf8'));

async function validateOptionEvidence(inventory) {
  const customVariants = new Set();
  for (const family of inventory.optionContracts) for (const variant of family.variants) {
    const id = `${family.id}/${variant.id}`;
    for (const language of ['python', 'rust']) {
      const evidence = variant[language];
      if (evidence?.deferred !== undefined) {
        assert.ok(DEFERRED_OPTION_VARIANTS.includes(id), `${id}: unreviewed deferral`);
        assert.deepEqual(Object.keys(evidence), ['deferred'], `${id}: deferred and native evidence are mutually exclusive`);
        assert.deepEqual(Object.keys(evidence.deferred), ['reason']);
        assert.ok(typeof evidence.deferred.reason === 'string' && evidence.deferred.reason.trim().length > 0, `${id}: missing deferral reason`);
      } else {
        assert.ok(Array.isArray(evidence?.behavioralEvidence) && evidence.behavioralEvidence.length > 0, `${id}: missing ${language} native evidence`);
        for (const proof of evidence.behavioralEvidence) {
          const source = await readFile(new URL(`../../${proof.path}`, import.meta.url), 'utf8');
          assert.ok(source.includes(proof.test), `${id}: missing ${language} proof ${proof.test}`);
        }
      }
    }
    if (DEFERRED_OPTION_VARIANTS.includes(id)) {
      customVariants.add(id);
      assert.ok(Array.isArray(variant.typescript?.behavioralEvidence) && variant.typescript.behavioralEvidence.length > 0, `${id}: missing TypeScript evidence`);
      for (const proof of variant.typescript.behavioralEvidence) {
        assert.ok(proof.path.startsWith('typescript/') && proof.path.endsWith('.test.ts'));
        const source = await readFile(new URL(`../../${proof.path}`, import.meta.url), 'utf8');
        const parsed = ts.createSourceFile(proof.path, source, ts.ScriptTarget.Latest, true);
        const names = new Set();
        const visit = (node) => {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['test', 'it'].includes(node.expression.text)
            && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) names.add(node.arguments[0].text);
          ts.forEachChild(node, visit);
        };
        visit(parsed);
        assert.ok(names.has(proof.test), `${id}: missing TypeScript test ${proof.test}`);
      }
    }
  }
  assert.deepEqual([...customVariants].sort(), DEFERRED_OPTION_VARIANTS, 'retain the reviewed custom protocol variants');
}

async function deferredCustomFixture() {
  const inventory = await readInventory();
  const variant = inventory.optionContracts.find((family) => family.id === 'compiled-composition').variants.find((entry) => entry.id === 'custom-explicit-native-protocols');
  const language = ['python', 'rust'].find((language) => variant[language]?.deferred !== undefined) ?? 'python';
  if (variant[language].deferred === undefined) {
    // Once both native ports ship, retain an independently authored deferral
    // fixture so the negative gate tests still exercise the deferral contract.
    variant[language] = { deferred: { reason: 'Explicit custom endpoint protocols are not ported to this SDK yet.' } };
  }
  return { inventory, variant, language };
}

async function implementedCustomFixture() {
  const inventory = await readInventory();
  for (const language of ['python', 'rust']) {
    const native = inventory.optionContracts.flatMap((family) => family.variants).find((variant) => variant[language]?.behavioralEvidence?.length > 0)[language];
    for (const family of inventory.optionContracts) for (const variant of family.variants) {
      if (DEFERRED_OPTION_VARIANTS.includes(`${family.id}/${variant.id}`) && variant[language].deferred !== undefined) {
        variant[language] = structuredClone(native);
      }
    }
  }
  return inventory;
}

for (const [name, mutate, diagnostic] of [
  ['missing native evidence on an existing variant', (inventory) => { inventory.optionContracts[0].variants[0].python.behavioralEvidence = []; }, /missing python native evidence/],
  ['missing TypeScript evidence on a deferred variant', (_inventory, variant) => { delete variant.typescript; }, /missing TypeScript evidence/],
  ['a deferral without a reason', (_inventory, variant, language) => { variant[language].deferred.reason = ' '; }, /missing deferral reason/],
  ['deferred and native evidence together', (_inventory, variant, language) => { variant[language].behavioralEvidence = []; }, /mutually exclusive/],
  ['a nonexistent TypeScript test', (_inventory, variant) => { variant.typescript.behavioralEvidence[0].test = 'nonexistent public protocol test'; }, /missing TypeScript test/],
  ['an unreviewed deferred variant id', (_inventory, variant) => { variant.id = 'unreviewed-deferral'; }, /unreviewed deferral/],
]) {
  test(`option evidence rejects ${name}`, async () => {
    const { inventory, variant, language } = await deferredCustomFixture();
    mutate(inventory, variant, language);
    await assert.rejects(validateOptionEvidence(inventory), diagnostic);
  });
}

test('option evidence accepts every custom protocol profile implemented by both native ports', async () => {
  await validateOptionEvidence(await implementedCustomFixture());
});

test('fully implemented custom protocol profiles still require TypeScript proof', async () => {
  const inventory = await implementedCustomFixture();
  const variant = inventory.optionContracts.find((family) => family.id === 'compiled-composition').variants.find((entry) => entry.id === 'custom-explicit-native-protocols');
  delete variant.typescript;
  await assert.rejects(validateOptionEvidence(inventory), /missing TypeScript evidence/);
});

test('the reviewed export inventory names the entire application facade', async () => {
  const inventory = JSON.parse(await readFile(new URL('../../conformance/sdk-runtime/export-contract.v1.json', import.meta.url), 'utf8'));
  assert.equal(inventory.schemaVersion, 'sdk-export-contract.v1');
  for (const [surface, namespace] of [['sdk', sdk]]) {
    const entries = inventory.exports.filter((entry) => entry.surface === surface);
    assert.deepEqual(entries.map((entry) => entry.typescript).sort(), Object.keys(namespace).sort());
    for (const entry of entries) {
      assert.ok(['application', 'integrator'].includes(entry.audience), `${surface}.${entry.typescript}: audience`);
      for (const language of ['python', 'rust']) {
        assert.equal(entry[language].implemented, true, `${surface}.${entry.typescript}: ${language} implementation`);
        assert.ok(entry[language].symbol.length > 0);
        assert.ok(entry[language].behavioralEvidence.length > 0, `${surface}.${entry.typescript}: ${language} behavioral evidence`);
        for (const evidence of entry[language].behavioralEvidence) {
          assert.ok(evidence.test.length > 0);
          const source = await readFile(new URL(`../../${evidence.path}`, import.meta.url), 'utf8');
          const testName = evidence.test.split('::').at(-1).split('[')[0];
          assert.ok(source.includes(testName), `${evidence.path}: missing proof ${evidence.test}`);
        }
      }
    }
  }
});

test('public option contracts retain declared fields and executable behavior variants', async () => {
  const inventory = JSON.parse(await readFile(new URL('../../conformance/sdk-runtime/export-contract.v1.json', import.meta.url), 'utf8'));
  await validateOptionEvidence(inventory);
  const families = new Set();
  for (const family of inventory.optionContracts) {
    assert.ok(!families.has(family.id), `duplicate option family ${family.id}`);
    families.add(family.id);
    assert.ok(family.variants.length > 0, `${family.id}: no behavior variants`);
    for (const definition of family.interfaces) {
      const source = await readFile(new URL(`../../${definition.path}`, import.meta.url), 'utf8');
      const parsed = ts.createSourceFile(definition.path, source, ts.ScriptTarget.Latest, true);
      const declaration = parsed.statements.find((statement) => (
        definition.kind === 'type' ? ts.isTypeAliasDeclaration(statement) : ts.isInterfaceDeclaration(statement)
      ) && statement.name.text === definition.name);
      assert.ok(declaration, `${definition.path}: missing ${definition.name}`);
      if (definition.kind === 'type') {
        const variants = ts.isUnionTypeNode(declaration.type) ? declaration.type.types : [declaration.type];
        const actual = variants.map((node) => {
          if (!ts.isTypeLiteralNode(node)) return { expression: node.getText(parsed).replace(/\s+/g, ' ') };
          const type = node.members.find((member) => member.name?.getText(parsed) === 'type');
          return {
            ...(type?.type ? { discriminant: type.type.getText(parsed) } : {}),
            properties: node.members.map((member) => member.name?.getText(parsed)).filter(Boolean).sort(),
          };
        });
        assert.deepEqual(actual, definition.declaredVariants, `${definition.name}: review changed public variants`);
      } else {
        assert.deepEqual(declaration.members.map((member) => member.name?.getText(parsed)).filter(Boolean).sort(), definition.declaredProperties, `${definition.name}: review changed public fields`);
        if (definition.requiredProperties !== undefined) {
          assert.deepEqual(declaration.members.filter((member) => member.questionToken === undefined).map((member) => member.name.getText(parsed)).sort(), definition.requiredProperties);
          assert.deepEqual(declaration.members.filter((member) => member.questionToken !== undefined).map((member) => member.name.getText(parsed)).sort(), definition.optionalProperties);
        }
      }
    }
  }
  // Resolve public re-exports. Runtime reflection
  // alone cannot notice a newly exported option or an added data field.
  const root = new URL('../../', import.meta.url).pathname;
  const entrypoint = `${root}typescript/packages/sdk/src/index.ts`;
  const program = ts.createProgram([entrypoint], { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ESNext, skipLibCheck: true, strict: true });
  const checker = program.getTypeChecker();
  const actual = [];
  function exportedTypes(surface, module) {
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      if (surface === 'sdk' && exported.name === 'ir') { exportedTypes('ir', symbol); continue; }
      for (const declaration of symbol.declarations ?? []) {
        if (!ts.isInterfaceDeclaration(declaration) && !ts.isTypeAliasDeclaration(declaration) && !ts.isEnumDeclaration(declaration)) continue;
        const source = declaration.getSourceFile().fileName;
        if (!source.startsWith(root) || source.includes('/node_modules/')) continue;
        const effectiveProperties = checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol)).filter((property) => (property.declarations ?? []).some((definition) => definition.getSourceFile().fileName.startsWith(root) && !definition.getSourceFile().fileName.includes('/node_modules/'))).map((property) => property.name).sort();
        actual.push({ surface, typescript: exported.name, path: source.slice(root.length).replace('/dist/', '/src/').replace(/\.d\.ts$/u, '.ts'), name: declaration.name.text, effectiveProperties });
      }
    }
  }
  exportedTypes('sdk', checker.getSymbolAtLocation(program.getSourceFile(entrypoint)));
  const identity = (value) => `${value.surface}.${value.typescript}`;
  assert.deepEqual(actual.map(identity).sort(), inventory.publicTypeContracts.map(identity).sort(), 'map every transitive public type export');
  for (const entry of inventory.publicTypeContracts) {
    const resolved = actual.find((candidate) => identity(candidate) === identity(entry));
    assert.equal(resolved.path, entry.definition.path);
    assert.equal(resolved.name, entry.definition.name);
    if (entry.effectiveProperties !== undefined) assert.deepEqual(resolved.effectiveProperties, entry.effectiveProperties, `${identity(entry)}: review changed inherited public fields`);
    const source = await readFile(new URL(`../../${resolved.path}`, import.meta.url), 'utf8');
    const parsed = ts.createSourceFile(resolved.path, source, ts.ScriptTarget.Latest, true);
    const declaration = parsed.statements.find((node) => (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && node.name.text === resolved.name);
    assert.ok(declaration);
    const coverage = entry.coverage;
    if (coverage.kind !== 'canonical-schema-and-ir-utilities') {
      if (ts.isInterfaceDeclaration(declaration)) {
        const fields = entry.definition.declaredProperties ?? inventory.optionContracts.find((family) => family.id === coverage.family)?.interfaces.find((definition) => definition.path === resolved.path && definition.name === resolved.name)?.declaredProperties;
        assert.deepEqual(declaration.members.map((member) => member.name?.getText(parsed)).filter(Boolean).sort(), fields, `${identity(entry)}: review changed public members`);
      } else if (ts.isTypeAliasDeclaration(declaration)) assert.equal(declaration.type.getText(parsed).replace(/\s+/gu, ' '), entry.definition.expression, `${identity(entry)}: review changed public alias`);
      else assert.deepEqual(declaration.members.map((member) => member.getText(parsed)), entry.definition.members);
    }
    if (coverage.kind === 'behavioral-contract') assert.ok(families.has(coverage.family), `${identity(entry)}: missing behavior family`);
    else if (coverage.kind === 'ir-utilities') assert.ok(inventory.exports.some((proof) => proof.surface === coverage.exportSurface));
    else {
      assert.equal(coverage.kind, 'canonical-schema-and-ir-utilities');
      assert.ok(JSON.parse(await readFile(new URL(`../../${coverage.schemaAsset}`, import.meta.url), 'utf8')).jsonSchema.$defs);
      for (const id of coverage.exportEvidence) assert.ok(inventory.exports.some((proof) => `${proof.surface}.${proof.typescript}` === id), `${identity(entry)}: missing executable IR proof`);
    }
  }
});

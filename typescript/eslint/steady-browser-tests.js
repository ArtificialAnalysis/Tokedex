/**
 * The patterns that made the dashboard's browser tests fail on a busy machine
 * with nothing broken: each reads the page once, waits for something that may
 * never come, runs on before the page is ready, or leans on another test.
 */
const TEXT_READS = ['allInnerTexts', 'allTextContents', 'count', 'getAttribute', 'innerText', 'inputValue', 'isChecked', 'isDisabled', 'isEnabled', 'isHidden', 'isVisible', 'textContent'];
/** What an assertion's own argument may not read, and what it may not hold from an earlier line. */
const READS = new Set([...TEXT_READS, 'ariaSnapshot', 'evaluate', 'evaluateAll']);
const HELD_READS = new Set(TEXT_READS);
const FRAMES = /\b(?:requestAnimationFrame|requestIdleCallback)\b/u;
/** Playwright calls that do nothing until they are awaited, or whose failure is lost. */
const ACTIONS = new Set([
  'addInitScript', 'check', 'click', 'dblclick', 'dispatchEvent', 'dragTo', 'fill', 'focus', 'goto', 'hover', 'press', 'pressSequentially', 'reload', 'route', 'scrollIntoViewIfNeeded', 'selectOption',
  'setChecked', 'setInputFiles', 'setViewportSize', 'tap', 'uncheck', 'unroute', 'waitFor', 'waitForFunction', 'waitForURL',
]);
/** Calls whose function runs in the page, where `element.click()` is the DOM's. */
const IN_PAGE = new Set(['addInitScript', 'evaluate', 'evaluateAll', 'evaluateHandle', 'waitForFunction']);
const RETRIED = /^expect(?:\.poll)?$/u;
/** Playwright's matchers that ask the page again until they pass, so each is a promise. */
const ASKS_AGAIN = /^to(?:Be(?:Attached|Checked|Disabled|Editable|Empty|Enabled|Focused|Hidden|InViewport|Visible)|Contain(?:Class|Text)|Have(?:Accessible\w+|Attribute|CSS|Class|Count|Id|JSProperty|Role|Screenshot|Text|Title|URL|Values?)|MatchAriaSnapshot|Pass)$/u;

const isFunction = (node) => /Function(?:Expression|Declaration)$/u.test(node?.type ?? '');
const property = (node) => (node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' ? node.property.name : undefined);
const sets = (object, name, value) => object?.type === 'ObjectExpression' && object.properties.some((entry) => entry.type === 'Property' && (entry.key.name ?? entry.key.value) === name && (value === undefined || entry.value.value === value));

/** Whether an expression is a read of the page, awaited: `await locator.count()`. */
const isRead = (node, reads) => node?.type === 'AwaitExpression' && node.argument.type === 'CallExpression' && reads.has(property(node.argument.callee));

/** The constant an argument names, or takes something from: `rows` in `rows.length`. */
const root = (node) => (node.type === 'MemberExpression' ? root(node.object) : node.type === 'CallExpression' ? root(node.callee) : node);

/** The assertion library call at the start of a matcher: `expect(rows, 'why')` in `expect(rows, 'why').not.toHaveCount(1)`. */
const subject = (node) => (node.type === 'CallExpression' && node.callee.type === 'Identifier' ? node : node.type === 'CallExpression' ? subject(node.callee) : node.type === 'MemberExpression' ? subject(node.object) : undefined);

/** Whether a call runs one test: `test('…', …)`, `ownerTest('…', …)`. */
const isTest = (node) => node?.type === 'CallExpression' && node.callee.type === 'Identifier' && /^(?:test|\w+Test)$/u.test(node.callee.name);

export default {
  meta: {
    type: 'problem',
    docs: { description: 'Refuse browser test patterns that fail when the machine is slow, or when tests run in another order.' },
    schema: [],
    messages: {
      motion: "Open the context with `reducedMotion: 'reduce'`, so nothing is measured or clicked while it is still moving.",
      idle: 'An idle network says nothing about the page, and may never come. Wait for what the page should show, or for `settled(page)` when nothing should.',
      fixed: 'A fixed wait is too short on a slow machine. Wait for what the page should show, for `settled(page)` when nothing should, or move the page’s clock with `page.clock`.',
      address: 'A pattern stops matching when the page adds something to its address, such as `?ws=`. Compare the part you mean: `(url) => url.pathname === …`.',
      key: "Press 'ControlOrMeta+…': Control does nothing for a shortcut on a Mac.",
      read: 'This reads the page once and never again. Use an assertion that retries, such as `await expect(locator).toHaveCount(1)` or `await expect.poll(() => …).toBe(…)`.',
      frame: 'A quiet page may draw no frame, and Playwright gives an evaluate no time limit. Use a wait with one.',
      unawaited: 'This is not awaited, so the test runs on before it is done, and its failure can land in another test.',
      handled: 'Playwright may already have sent a request on when its route was removed, and `continue()` then fails. Hand it back with `route.fallback()`.',
      order: 'Each test must pass alone and in any order, so tests do not depend on one another. Seed what this one needs in `beforeEach` or a fixture.',
      shared: 'Another test would find what this one leaves here. Keep it in the test, or set it in `beforeEach`.',
      launch: 'Take the `browser` fixture: it slows the page in a stress run and closes with the worker.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    /** Whether anything in an expression, short of a function it passes on, reads the page. */
    const reads = (node) => {
      if (node === null || isFunction(node)) return false;
      if (isRead(node, READS)) return true;
      return (sourceCode.visitorKeys[node.type] ?? []).some((key) => [node[key]].flat().some((child) => child && reads(child)));
    };
    /** Whether what is asserted, not what it is compared with, holds what an earlier line read once: `const rows = await list.allInnerTexts()`. */
    const holdsRead = (node) => {
      const { type, name } = root(node);
      if (type !== 'Identifier') return false;
      const [definition] = variable(node, name)?.defs ?? [];
      return definition?.type === 'Variable' && definition.parent.kind === 'const' && isRead(definition.node.init, HELD_READS);
    };
    const variable = (node, name) => {
      for (let scope = sourceCode.getScope(node); scope !== null; scope = scope.upper) if (scope.set.has(name)) return scope.set.get(name);
      return undefined;
    };
    /** The nearest function around a node that is an argument of a call that passes `test`. */
    const within = (node, test) => sourceCode.getAncestors(node).some((ancestor) => isFunction(ancestor) && ancestor.parent.type === 'CallExpression' && test(ancestor.parent));
    const inPage = (node) => within(node, (call) => IN_PAGE.has(property(call.callee)));
    const retried = (node) => within(node, (call) => RETRIED.test(sourceCode.getText(call.callee)));
    return {
      CallExpression(node) {
        const called = property(node.callee);
        const [first] = node.arguments;
        const on = called === undefined ? undefined : sourceCode.getText(node.callee.object);
        if ((called === 'newContext' && on !== 'request') || (called === 'newPage' && node.arguments.length > 0)) {
          if (!sets(first, 'reducedMotion')) context.report({ node: node.callee, messageId: 'motion' });
        } else if (called === 'waitForTimeout') context.report({ node, messageId: 'fixed' });
        else if (called === 'waitForURL' && first?.type !== 'ArrowFunctionExpression' && first?.type !== 'Identifier') context.report({ node, messageId: 'address' });
        else if (called === 'press' && node.arguments.some((argument) => argument.type === 'Literal' && /^(?:Control|Meta)\+/u.test(String(argument.value)))) context.report({ node, messageId: 'key' });
        else if (called === 'evaluate' && isFunction(first) && FRAMES.test(sourceCode.getText(first))) context.report({ node: node.callee, messageId: 'frame' });
        else if (called === 'continue' && on === 'route') context.report({ node, messageId: 'handled' });
        else if (called === 'launch' && on === 'chromium' && /\.test\.mjs$/u.test(context.filename)) context.report({ node, messageId: 'launch' });
        else if (called === 'configure' && sets(first, 'mode', 'serial')) context.report({ node, messageId: 'order' });
        else if ((called === 'beforeAll' || called === 'afterAll') && /[tT]est$/u.test(on)) context.report({ node: node.callee, messageId: 'order' });

        const asserts = on === 'assert' || (node.callee.type === 'Identifier' && node.callee.name === 'expect');
        if (asserts && !retried(node) && (node.arguments.some(reads) || (first !== undefined && holdsRead(first)))) context.report({ node, messageId: 'read' });
      },
      ExpressionStatement({ expression }) {
        if (expression.type !== 'CallExpression') return;
        const called = property(expression.callee);
        if (called === undefined || inPage(expression)) return;
        const matcher = ASKS_AGAIN.test(called) && subject(expression)?.callee.name === 'expect';
        const polls = /^to[A-Z]/u.test(called) && /^expect\.poll\(/u.test(sourceCode.getText(expression));
        if (ACTIONS.has(called) || matcher || polls) context.report({ node: expression, messageId: 'unawaited' });
      },
      AssignmentExpression(node) {
        if (node.left.type !== 'Identifier') return;
        const found = variable(node, node.left.name);
        if (found?.scope.type === 'module' && within(node, isTest)) context.report({ node, messageId: 'shared' });
      },
      Literal(node) {
        if (node.value === 'networkidle') context.report({ node, messageId: 'idle' });
      },
    };
  },
};

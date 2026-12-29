/**
 * A call that sends a request must say what happens on a redirect. The default
 * follows it, which can carry a provider key or a prompt to another host.
 */
const REQUESTS = /^#?(?:fetch|fetchImpl|fetcher|\w+Fetch)$/u;

const calledName = (callee) => {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined;
  if (callee.property.type === 'PrivateIdentifier') return `#${callee.property.name}`;
  // `app.fetch(request)` serves a request and `store.fetch(id)` reads a store; only these send one.
  return callee.object.type === 'Identifier' && ['globalThis', 'window', 'self', 'options', 'config'].includes(callee.object.name) ? callee.property.name : undefined;
};

/** Whether an address is a path on the page's own origin. */
const sameOrigin = (argument) => (argument?.type === 'Literal' && typeof argument.value === 'string' && /^\/(?!\/)/u.test(argument.value))
  || (argument?.type === 'TemplateLiteral' && /^\/(?!\/)/u.test(argument.quasis[0].value.raw));

/** Whether a spread is the caller's own `init`, whatever it is cast to. */
const passesOn = (argument) => (argument.type === 'TSAsExpression' ? passesOn(argument.expression) : argument.type === 'Identifier' && argument.name === 'init');

export default {
  meta: {
    type: 'problem',
    docs: { description: 'Require every request to declare how it handles a redirect.' },
    schema: [],
    messages: {
      missing: "Say what a redirect does: `redirect: 'manual'` or `'error'` for a request that carries a key or a prompt. fetch follows it by default, to any host.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = calledName(node.callee);
        if (name === undefined || !REQUESTS.test(name) || sameOrigin(node.arguments[0])) return;
        const init = node.arguments[1];
        // A wrapper passes its caller's options on; the caller declares them.
        if (init !== undefined && init.type !== 'ObjectExpression') return;
        // One argument that isn't an address is a Request, or this is no fetch.
        if (init === undefined && node.arguments[0]?.type !== 'Literal' && node.arguments[0]?.type !== 'TemplateLiteral') return;
        const declared = init?.properties.some((property) => (property.type === 'SpreadElement'
          ? passesOn(property.argument)
          : !property.computed && (property.key.name ?? property.key.value) === 'redirect'));
        if (!declared) context.report({ node: node.callee, messageId: 'missing' });
      },
    };
  },
};

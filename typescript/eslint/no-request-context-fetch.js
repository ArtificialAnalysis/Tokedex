/**
 * Bans a `fetch` property on RequestContext-shaped objects.
 *
 * Providers bind their fetch at FACTORY construction and never read one off
 * the per-request context, so a context-level `fetch` is silently ignored and
 * the request goes to the live provider API — in tests, that means real
 * network egress and real spend. TypeScript alone cannot police this: the
 * excess-property check runs only on a fresh literal assigned directly to a
 * typed target, so the dominant style —
 *
 *     const ctx = { signal, fetch };
 *     provider.chat(request, ctx);
 *
 * — compiles clean. This rule covers the named-literal shape the compiler
 * cannot, alongside the annotated and call-site shapes.
 */

// "ctx", "context", a camelCase/underscored continuation of either
// ("ctxForRetry", "contextWithFetch"), or a "...Ctx"/"...Context" suffix.
const CTX_NAME = /^(ctx|context)$|^(ctx|context)[^a-z]|(Ctx|Context)$/;

// The only ProviderClient surface that takes a RequestContext (chat on
// BaseProviderClient, stream via the streaming capability). Both take it as
// the second argument; both are called as methods and, in tests, bare after
// being destructured off a client.
const CONTEXT_TAKING_METHODS = new Set(['chat', 'stream']);
const CONTEXT_ARG_INDEX = 1;

function contextArgumentOf(callNode) {
  const callee = callNode.callee;
  const name =
    callee.type === 'Identifier'
      ? callee.name
      : callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier'
        ? callee.property.name
        : null;
  if (!name || !CONTEXT_TAKING_METHODS.has(name)) return null;
  return callNode.arguments[CONTEXT_ARG_INDEX] ?? null;
}

function resolveVariable(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const found = current.variables.find((variable) => variable.name === name);
    if (found) return found;
  }
  return null;
}

function typeReferencesRequestContext(typeNode) {
  if (!typeNode) return false;
  switch (typeNode.type) {
    case 'TSTypeReference': {
      const name = typeNode.typeName;
      if (name.type === 'Identifier' && name.name === 'RequestContext') return true;
      if (name.type === 'TSQualifiedName' && name.right.name === 'RequestContext') return true;
      const args = typeNode.typeArguments ?? typeNode.typeParameters;
      return Boolean(args) && args.params.some(typeReferencesRequestContext);
    }
    case 'TSUnionType':
    case 'TSIntersectionType':
      return typeNode.types.some(typeReferencesRequestContext);
    case 'TSParenthesizedType':
    case 'TSTypeOperator':
      return typeReferencesRequestContext(typeNode.typeAnnotation);
    default:
      return false;
  }
}

function isFetchProperty(prop) {
  if (prop.type !== 'Property') return false;
  if (prop.computed) return false;
  if (prop.key.type === 'Identifier') return prop.key.name === 'fetch';
  if (prop.key.type === 'Literal') return prop.key.value === 'fetch';
  return false;
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Ban a `fetch` property on RequestContext objects; providers only honour fetch injected at the factory',
    },
    schema: [],
    messages: {
      noCtxFetch:
        'RequestContext has no `fetch`: providers never read it, so the request silently goes to the ' +
        'live API. Inject fetch at the provider factory instead, e.g. `openai({ apiKey, fetch })`.',
    },
  },

  create(context) {
    function isRequestContextObject(objectNode) {
      let node = objectNode;
      let parent = node.parent;
      while (
        parent &&
        (parent.type === 'TSAsExpression' ||
          parent.type === 'TSSatisfiesExpression' ||
          parent.type === 'TSTypeAssertion' ||
          parent.type === 'TSNonNullExpression')
      ) {
        if (typeReferencesRequestContext(parent.typeAnnotation)) return true;
        node = parent;
        parent = node.parent;
      }
      if (!parent) return false;
      if (parent.type === 'VariableDeclarator' && parent.init === node && parent.id.type === 'Identifier') {
        if (parent.id.typeAnnotation && typeReferencesRequestContext(parent.id.typeAnnotation.typeAnnotation)) {
          return true;
        }
        return CTX_NAME.test(parent.id.name);
      }
      if (parent.type === 'CallExpression' && contextArgumentOf(parent) === node) {
        return true;
      }
      return false;
    }

    // A property is reachable both as a literal and through the variable it was
    // bound to (`const ctx = { signal, fetch }; provider.chat(req, ctx)`); report
    // each one once.
    const reported = new Set();
    function reportFetchProperties(objectNode) {
      for (const prop of objectNode.properties) {
        if (isFetchProperty(prop) && !reported.has(prop)) {
          reported.add(prop);
          context.report({ node: prop, messageId: 'noCtxFetch' });
        }
      }
    }

    return {
      ObjectExpression(node) {
        if (!isRequestContextObject(node)) return;
        reportFetchProperties(node);
      },
      // The name heuristic above cannot see a context bound under an unrelated
      // name, which the removed `fetch?: never` tombstone caught by type. Follow
      // the argument back to its declaration to keep that coverage.
      CallExpression(node) {
        const arg = contextArgumentOf(node);
        if (!arg || arg.type !== 'Identifier') return;
        const variable = resolveVariable(context.sourceCode.getScope(node), arg.name);
        if (!variable || variable.defs.length !== 1) return;
        const def = variable.defs[0];
        if (def.type !== 'Variable' || def.node.type !== 'VariableDeclarator') return;
        if (def.node.init?.type !== 'ObjectExpression') return;
        reportFetchProperties(def.node.init);
      },
      AssignmentExpression(node) {
        const left = node.left;
        if (left.type !== 'MemberExpression' || left.computed) return;
        if (left.property.type !== 'Identifier' || left.property.name !== 'fetch') return;
        let target = left.object;
        while (target.type === 'TSAsExpression' || target.type === 'TSNonNullExpression') {
          target = target.expression;
        }
        if (target.type === 'Identifier' && CTX_NAME.test(target.name)) {
          context.report({ node: left, messageId: 'noCtxFetch' });
        }
      },
    };
  },
};

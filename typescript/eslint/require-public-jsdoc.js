/**
 * Requires a doc comment on each exported declaration, and on each member of an
 * exported interface or class. The SDK's public files and core turn this on, so
 * what a caller hovers over in an editor says what it does.
 *
 * Private and `#` members are skipped, as are constructors and overload
 * implementations, whose signatures carry the comment.
 */

function hasDocComment(sourceCode, node) {
  const target = node.parent?.type === 'ExportNamedDeclaration' ? node.parent : node;
  return sourceCode.getCommentsBefore(target).some((comment) => comment.type === 'Block' && comment.value.startsWith('*'));
}

function nameOf(node) {
  if (node.id?.name !== undefined) return node.id.name;
  if (node.key?.name !== undefined) return node.key.name;
  if (node.key?.value !== undefined) return String(node.key.value);
  return node.declarations?.[0]?.id?.name ?? '(anonymous)';
}

export default {
  meta: {
    type: 'suggestion',
    docs: { description: 'Require doc comments on the public SDK surface.' },
    messages: { missing: 'Add a doc comment to the public {{kind}} `{{name}}`.' },
    schema: [],
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const report = (node, kind) => {
      if (!hasDocComment(sourceCode, node)) context.report({ node, messageId: 'missing', data: { kind, name: nameOf(node) } });
    };
    const memberIsPublic = (member) => member.accessibility !== 'private' && member.accessibility !== 'protected' && member.key?.type !== 'PrivateIdentifier';
    return {
      ExportNamedDeclaration(node) {
        const declaration = node.declaration;
        if (declaration === null || declaration === undefined) return;
        // A later overload shares the first signature's comment.
        if (declaration.type === 'TSDeclareFunction' || declaration.type === 'FunctionDeclaration') {
          const previous = node.parent.body[node.parent.body.indexOf(node) - 1];
          const sameFunction = previous?.declaration?.id?.name === declaration.id?.name;
          if (!sameFunction) report(declaration, 'function');
          return;
        }
        report(declaration, declaration.type.replace(/^TS|Declaration$/g, '').toLowerCase());
        const members = declaration.type === 'TSInterfaceDeclaration' ? declaration.body.body
          : declaration.type === 'ClassDeclaration' ? declaration.body.body : [];
        let previousName;
        for (const member of members) {
          if (member.type === 'StaticBlock' || member.kind === 'constructor' || !memberIsPublic(member)) continue;
          const name = member.key?.name;
          // An interface or class method's overloads share the first one's comment.
          if (name === undefined || name !== previousName) report(member, 'member');
          previousName = name;
        }
      },
    };
  },
};

/** Reports a comment that cites a task or pull request by its number alone, which a reader of the public code cannot look up. */

// Matches the citation, not every number: comments also hold colours, anchors, standards and numbered examples.
const CITATION = /\b(?:[Tt]asks?|[Tt]ickets?|[Ii]ssues?|PRs?|[Pp]ull requests?|[Pp]er) #\d+\b|#\d+'s [A-Z]+\d+\b|\b[A-Z]{2,}\d+ \(#\d+\)/;

export default {
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow comments that cite a task or pull request by its number alone.' },
    messages: { citation: 'Readers cannot look up `{{citation}}`. Give the reason itself, or the full URL.' },
    schema: [],
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const citation = CITATION.exec(comment.value)?.[0];
          if (citation !== undefined) context.report({ loc: comment.loc, messageId: 'citation', data: { citation } });
        }
      },
    };
  },
};

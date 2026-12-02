/**
 * The `additional_tools` item pinned Codex 0.152.0 sends in its requests to
 * gpt-5.6-luna, captured from a replay run. The grammar is exact; the
 * descriptions and parameter schemas are trimmed.
 */
const CODEX_CODE_MODE_DECLARATION = Object.freeze({
  role: "developer",
  tools: [
    {
      description: "Run code.",
      name: "functions",
      tools: [
        {
          description: "Run JavaScript that calls the tools object.",
          format: {
            definition:
              "\nstart: pragma_source | plain_source\npragma_source: PRAGMA_LINE NEWLINE SOURCE\nplain_source: SOURCE\n\nPRAGMA_LINE: /[ \\t]*\\/\\/ @exec:[^\\r\\n]*/\nNEWLINE: /\\r?\\n/\nSOURCE: /[\\s\\S]+/\n",
            syntax: "lark",
            type: "grammar",
          },
          name: "exec",
          type: "custom",
        },
        {
          description: "Wait on a running exec cell.",
          name: "wait",
          parameters: { properties: {}, type: "object" },
          strict: false,
          type: "function",
        },
        {
          description: "Ask the user.",
          name: "request_user_input",
          parameters: { properties: {}, type: "object" },
          strict: false,
          type: "function",
        },
      ],
      type: "namespace",
    },
  ],
  type: "additional_tools",
});

export { CODEX_CODE_MODE_DECLARATION };

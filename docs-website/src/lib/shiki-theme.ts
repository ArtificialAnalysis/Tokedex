import type { ThemeRegistrationRaw } from "shiki";

/**
 * Tokedex branded code theme — always dark, in both light and dark site modes.
 * Rebuilt from AA's EditorialStyles Prism brand-token map (see
 * docs-website/DESIGN.md §1.4):
 *   strings = YELLOW, functions = ORANGE, keywords = PURPLE-LIGHT,
 *   numbers/booleans/tags = LIME, operators = MAGENTA, regex/vars = MINT,
 *   comments/punctuation = neutral-500. Base #E7E7E7 on #1F1F1F.
 *
 * NOTE: Shiki's `ThemeRegistrationRaw` requires `settings`; rehype-pretty-code
 * detects a custom JSON theme via `tokenColors`. Expose both keys.
 */
const COMMENT = "#959595";
const PUNCT = "#959595";
const LIME = "#CEFF73";
const YELLOW = "#FDE002";
const MAGENTA = "#E676FD";
const PURPLE_LIGHT = "#C394FF";
const ORANGE = "#FF7734";
const MINT = "#B1FDEB";
const BASE = "#E7E7E7";

const tokens = [
  { settings: { background: "#1F1F1F", foreground: BASE } },
  {
    scope: ["comment", "punctuation.definition.comment", "string.comment"],
    settings: { foreground: COMMENT, fontStyle: "italic" },
  },
  {
    scope: [
      "punctuation",
      "meta.brace",
      "punctuation.separator",
      "punctuation.terminator",
      "punctuation.definition.parameters",
      "punctuation.definition.array",
      "punctuation.accessor",
    ],
    settings: { foreground: PUNCT },
  },
  {
    // numbers / booleans / constants / tags / object keys → lime
    scope: [
      "constant.numeric",
      "constant.language",
      "constant.language.boolean",
      "constant.language.null",
      "constant.language.undefined",
      "support.constant",
      "variable.other.constant",
      "entity.name.tag",
      "meta.object-literal.key",
      "support.type.property-name",
    ],
    settings: { foreground: LIME },
  },
  {
    // strings / attributes / chars → yellow
    scope: [
      "string",
      "string.quoted",
      "string.template",
      "constant.other.symbol",
      "constant.character",
      "constant.character.escape",
      "entity.other.attribute-name",
      "markup.inserted",
      "meta.attribute-selector",
    ],
    settings: { foreground: YELLOW },
  },
  {
    // operators / entities / urls → magenta
    scope: [
      "keyword.operator",
      "keyword.operator.assignment",
      "keyword.operator.arithmetic",
      "keyword.operator.logical",
      "entity.other",
      "markup.underline.link",
    ],
    settings: { foreground: MAGENTA },
  },
  {
    // keywords / storage / at-rules → purple-light
    scope: [
      "keyword",
      "keyword.control",
      "keyword.control.import",
      "keyword.control.flow",
      "keyword.control.at-rule",
      "storage",
      "storage.type",
      "storage.modifier",
      "variable.language",
      "markup.bold",
    ],
    settings: { foreground: PURPLE_LIGHT },
  },
  {
    // functions / classes / types → orange
    scope: [
      "entity.name.function",
      "support.function",
      "meta.function-call.generic",
      "variable.function",
      "entity.name.type",
      "entity.name.class",
      "support.class",
      "support.type",
      "entity.other.inherited-class",
      "meta.type.annotation",
    ],
    settings: { foreground: ORANGE },
  },
  {
    // regex / variables → mint
    scope: [
      "variable",
      "variable.other",
      "variable.parameter",
      "string.regexp",
      "constant.regexp",
    ],
    settings: { foreground: MINT },
  },
  {
    scope: ["markup.deleted"],
    settings: { foreground: "#F87171" },
  },
];

export const aaRouterCodeTheme = {
  name: "aa-router-dark",
  type: "dark",
  colors: {
    "editor.background": "#1F1F1F",
    "editor.foreground": BASE,
    "editorLineNumber.foreground": "#959595",
  },
  settings: tokens,
  tokenColors: tokens,
} as unknown as ThemeRegistrationRaw;

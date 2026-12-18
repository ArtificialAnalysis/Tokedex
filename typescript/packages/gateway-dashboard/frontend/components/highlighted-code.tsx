// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import type { ReactNode, Ref } from 'react';
import bash from 'refractor/bash';
import { refractor } from 'refractor/core';
import json from 'refractor/json';
import nginx from 'refractor/nginx';
import python from 'refractor/python';
import rust from 'refractor/rust';
import toml from 'refractor/toml';
import typescript from 'refractor/typescript';
import yaml from 'refractor/yaml';

for (const grammar of [bash, json, nginx, python, rust, toml, typescript, yaml]) {
  refractor.register(grammar);
}
refractor.alias('json', 'jsonc');
// Bash's built-in command list omits npx. Match only a command at the start of a line.
const bashGrammar = refractor.languages.bash;
if (!bashGrammar) throw new Error('Bash grammar registration failed');
Object.assign(bashGrammar, {
  'package-runner': { pattern: /^npx(?=\s)/m, alias: 'function' },
});

type TokenNode = ReturnType<typeof refractor.highlight>['children'][number];

function renderToken(node: TokenNode, index: number): ReactNode {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return null;
  const classes = node.properties.className;
  return <span key={index} className={Array.isArray(classes) ? classes.join(' ') : undefined}>{node.children.map(renderToken)}</span>;
}

/** Highlight display text without changing its bytes or retaining a revealed key after unmount. */
export function HighlightedCode({ text, language, ref }: {
  text: string;
  language: string;
  ref?: Ref<HTMLElement>;
}) {
  const grammar = language.toLowerCase();
  const content = refractor.registered(grammar) ? refractor.highlight(text, grammar).children.map(renderToken) : text;
  return <code className="syntax-code" ref={ref}>{content}</code>;
}

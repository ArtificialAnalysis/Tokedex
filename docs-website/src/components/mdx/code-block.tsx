"use client";

import { Children, isValidElement, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

const LANG_LABELS: Record<string, string> = {
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  bash: "Shell",
  sh: "Shell",
  shell: "Shell",
  zsh: "Shell",
  console: "Shell",
  json: "JSON",
  jsonc: "JSON",
  py: "Python",
  python: "Python",
  rust: "Rust",
  rs: "Rust",
  go: "Go",
  toml: "TOML",
  yaml: "YAML",
  yml: "YAML",
  http: "HTTP",
  md: "Markdown",
  mdx: "MDX",
  diff: "Diff",
};

function langLabel(lang?: string): string {
  if (!lang || lang === "plaintext" || lang === "text") return "";
  return LANG_LABELS[lang] ?? lang.toUpperCase();
}

type AnyProps = Record<string, unknown> & { children?: ReactNode };

/**
 * Branded code-block chrome around rehype-pretty-code output: a filename/lang
 * bar with a copy button, wrapping the always-dark highlighted <pre>.
 */
export function CodeFigure(props: AnyProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  let filename = "";
  let lang: string | undefined;
  const rendered: ReactNode[] = [];

  for (const child of Children.toArray(props.children)) {
    if (isValidElement(child)) {
      const p = child.props as AnyProps;
      if (p["data-rehype-pretty-code-title"] !== undefined) {
        filename = typeof p.children === "string" ? p.children : "";
        lang = lang ?? (p["data-language"] as string | undefined);
        continue; // replaced by our own bar
      }
      if (child.type === "pre" || p["data-language"] !== undefined) {
        lang = lang ?? (p["data-language"] as string | undefined);
      }
    }
    rendered.push(child);
  }

  const label = langLabel(lang);

  async function onCopy() {
    const pre = ref.current?.querySelector("pre");
    const text = pre?.innerText ?? pre?.textContent ?? "";
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }

  return (
    <div className="code-block" ref={ref}>
      <div className="code-bar">
        <span className="code-filename">{filename || label || "code"}</span>
        <div className="code-bar-right">
          {filename && label ? <span className="code-lang">{label}</span> : null}
          <button type="button" className="code-copy" onClick={onCopy} aria-label={copied ? "Copied" : "Copy code to clipboard"}>
            {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>
      {rendered}
    </div>
  );
}

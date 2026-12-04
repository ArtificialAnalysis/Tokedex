// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { Lexer, type Token, type Tokens } from 'marked';
import type { ReactNode } from 'react';

// Model output is untrusted, and this is an administrative console. The text
// is lexed into Markdown tokens and each token becomes a React element, so the
// page never parses it as HTML: raw HTML shows as its text, a link is a link
// only for http, https and mailto, and an image is its alt text.

// `http:/path`, without the slashes, would resolve on this console's own origin.
const SAFE_LINK = /^(?:https?:\/\/|mailto:)/iu;

/** `href` when the page may link it: an http, https or mailto URL, otherwise undefined. */
export function safeHref(href: string): string | undefined {
  const trimmed = href.trim();
  return SAFE_LINK.test(trimmed) ? trimmed : undefined;
}

function inline(tokens: readonly Token[] | undefined, key: string): ReactNode[] {
  return (tokens ?? []).map((token, index) => inlineToken(token, `${key}.${index}`));
}

function inlineToken(token: Token, key: string): ReactNode {
  switch (token.type) {
    case 'strong': return <strong key={key}>{inline((token as Tokens.Strong).tokens, key)}</strong>;
    case 'em': return <em key={key}>{inline((token as Tokens.Em).tokens, key)}</em>;
    case 'del': return <del key={key}>{inline((token as Tokens.Del).tokens, key)}</del>;
    case 'codespan': return <code key={key}>{(token as Tokens.Codespan).text}</code>;
    case 'br': return <br key={key} />;
    case 'link': {
      const link = token as Tokens.Link;
      const href = safeHref(link.href);
      const children = inline(link.tokens, key);
      return href === undefined
        ? <span key={key}>{children}</span>
        : <a key={key} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
    }
    case 'image': {
      const image = token as Tokens.Image;
      return <span key={key} className="md-image">[image{image.text ? `: ${image.text}` : ''}]</span>;
    }
    case 'text': {
      const text = token as Tokens.Text;
      return text.tokens?.length ? <span key={key}>{inline(text.tokens, key)}</span> : text.text;
    }
    // The source text, never markup: `escape` tokens hold the character a backslash escaped.
    case 'escape': return (token as Tokens.Escape).text;
    default: return token.raw;
  }
}

function blocks(tokens: readonly Token[], key: string): ReactNode[] {
  return tokens.map((token, index) => block(token, `${key}.${index}`));
}

function block(token: Token, key: string): ReactNode {
  switch (token.type) {
    case 'space':
    case 'def':
      return null;
    case 'heading': {
      const heading = token as Tokens.Heading;
      const Tag = `h${Math.min(Math.max(heading.depth, 1), 6)}` as 'h1';
      return <Tag key={key}>{inline(heading.tokens, key)}</Tag>;
    }
    case 'paragraph': return <p key={key}>{inline((token as Tokens.Paragraph).tokens, key)}</p>;
    case 'code': return <pre key={key} className="md-code"><code>{(token as Tokens.Code).text}</code></pre>;
    case 'blockquote': return <blockquote key={key}>{blocks((token as Tokens.Blockquote).tokens, key)}</blockquote>;
    case 'hr': return <hr key={key} />;
    case 'list': {
      const list = token as Tokens.List;
      const items = list.items.map((item, index) => (
        <li key={`${key}.${index}`}>
          {item.task && <input type="checkbox" checked={item.checked === true} disabled readOnly />}
          {list.loose ? blocks(item.tokens, `${key}.${index}`) : item.tokens.map((child, at) => child.type === 'text'
            ? <span key={`${key}.${index}.${at}`}>{inline((child as Tokens.Text).tokens ?? [child], `${key}.${index}.${at}`)}</span>
            : block(child, `${key}.${index}.${at}`))}
        </li>
      ));
      return list.ordered
        ? <ol key={key} start={typeof list.start === 'number' && list.start !== 1 ? list.start : undefined}>{items}</ol>
        : <ul key={key}>{items}</ul>;
    }
    case 'table': {
      const table = token as Tokens.Table;
      const align = (index: number) => (table.align[index] ? `md-align-${table.align[index]}` : undefined);
      return (
        <div key={key} className="md-table">
          <table>
            <thead><tr>{table.header.map((cell, index) => <th key={index} className={align(index)}>{inline(cell.tokens, `${key}.h${index}`)}</th>)}</tr></thead>
            <tbody>{table.rows.map((row, r) => <tr key={r}>{row.map((cell, index) => <td key={index} className={align(index)}>{inline(cell.tokens, `${key}.${r}.${index}`)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    }
    // Raw HTML is shown as the text it is.
    case 'html': return <p key={key} className="md-html">{(token as Tokens.HTML).text}</p>;
    case 'text': {
      const text = token as Tokens.Text;
      return <p key={key}>{text.tokens?.length ? inline(text.tokens, key) : text.text}</p>;
    }
    default: return <p key={key}>{token.raw}</p>;
  }
}

/**
 * `text` as Markdown, built from React elements: headings, emphasis, lists,
 * inline and fenced code, links, tables and blockquotes. Partial text, as it
 * streams, renders too: an unclosed fence runs to the end of the text.
 */
export function Markdown({ text, className, id }: { text: string; className?: string; id?: string }) {
  return <div id={id} className={['markdown', className].filter(Boolean).join(' ')}>{blocks(new Lexer({ gfm: true }).lex(text), 'md')}</div>;
}

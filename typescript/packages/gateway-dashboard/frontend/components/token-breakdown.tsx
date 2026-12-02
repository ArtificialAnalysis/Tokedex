// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// A call's or a trace's tokens: input over output as bars on one scale, each
// split by token type, and a table under them that holds every count, so the
// bars show nothing the text does not.

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { formatNumber, formatTokens } from '../../src/client.js';
import { cacheSentence, formatShare, type CountReporting, type TokenBreakdown } from '../../src/token-breakdown.js';

/** One colour per token type, wherever tokens are drawn; `input` is input whose cache use is not known. */
type TokenType = 'cache-read' | 'cache-write' | 'fresh' | 'input' | 'response' | 'reasoning';
type Part = readonly [type: TokenType, label: string, tokens: number];

export function TokenBreakdownCard({ breakdown }: { breakdown: TokenBreakdown }) {
  const { cacheRead, cacheWrite, uncached, unreported, input, output, reasoning, reads, writes, saidUnreported } = breakdown;
  if (input === 0 && output === 0) return null;
  const scale = Math.max(input, output);
  // A count shows as zero only where it is zero for all the input, as the sentence says "none" only then,
  // and input no call said anything of is drawn whole.
  const split = unreported < input;
  const zeroKnown = (reporting: CountReporting) => reporting === 'all' && unreported === 0;
  const inputParts: Part[] = split
    ? [
        ...(zeroKnown(reads) || cacheRead > 0 ? [['cache-read', 'Cache read', cacheRead] as const] : []),
        ...(zeroKnown(writes) || cacheWrite > 0 ? [['cache-write', 'Cache write', cacheWrite] as const] : []),
        // Fresh only where every call said what it read and wrote, and uncached only where each said what it read.
        ['fresh', reads === 'all' ? (writes === 'all' ? 'Fresh input' : 'Uncached input') : 'Remaining input', uncached],
        ...(unreported > 0 ? [['input', saidUnreported ? 'Cache use not reported' : 'Cache use not known', unreported] as const] : []),
      ]
    : [['input', 'Input', input]];
  // Reasoning is a part of the output only where the model reported some.
  const outputParts: Part[] = reasoning > 0 ? [['response', 'Response', output - reasoning], ['reasoning', 'Reasoning', reasoning]] : [['response', 'Response', output]];
  const sentence = cacheSentence(breakdown);
  return (
    <div className="card token-breakdown">
      <div className="card-head">
        <h3>Tokens</h3>
      </div>
      <div className="card-body token-body">
        {sentence !== null && <p className="notice">{sentence}</p>}
        <div className="token-bars" aria-hidden="true">
          <TokenBar label="Input" total={input} scale={scale} parts={inputParts} />
          <TokenBar label="Output" total={output} scale={scale} parts={outputParts} />
        </div>
      </div>
      <div className="tbl-scroll">
        <table className="tbl token-table">
          <thead>
            <tr>
              <th scope="col">Tokens</th>
              <th scope="col" className="num">
                Count
              </th>
              <th scope="col" className="num">
                Share
              </th>
            </tr>
          </thead>
          <tbody>
            <TotalRow label="Input" tokens={input} />
            {split && inputParts.map(([type, label, tokens]) => <PartRow key={type} type={type} label={label} tokens={tokens} total={input} />)}
            <TotalRow label="Output" tokens={output} />
            {reasoning > 0 && outputParts.map(([type, label, tokens]) => <PartRow key={type} type={type} label={label} tokens={tokens} total={output} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TotalRow({ label, tokens }: { label: string; tokens: number }) {
  return (
    <tr className="token-total">
      <th scope="row">{label}</th>
      <td className="num">{formatNumber(tokens)}</td>
      <td className="num" />
    </tr>
  );
}

function PartRow({ type, label, tokens, total }: { type: TokenType; label: string; tokens: number; total: number }) {
  return (
    <tr>
      <th scope="row">
        <span className={`token-swatch tok-${type}`} aria-hidden="true" />
        {label}
      </th>
      <td className="num">{formatNumber(tokens)}</td>
      <td className="num">{formatShare(tokens / total)}</td>
    </tr>
  );
}

function TokenBar({ label, total, scale, parts }: { label: string; total: number; scale: number; parts: readonly Part[] }) {
  return (
    <>
      <span className="token-bar-label">{label}</span>
      <span className="token-bar-total">{formatTokens(total)}</span>
      <span className="token-track">
        <Proportion className="token-bar" property="width" value={`${(total / scale) * 100}%`}>
          {parts
            .filter(([, , tokens]) => tokens > 0)
            .map(([type, , tokens]) => (
              <Proportion key={type} className={`token-seg tok-${type}`} property="flex-grow" value={String(tokens)} />
            ))}
        </Proportion>
      </span>
    </>
  );
}

/**
 * Geometry that depends on the data, set through the CSSOM, which a CSP
 * without 'unsafe-inline' permits, so no style attribute reaches the markup.
 */
function Proportion({ className, property, value, children }: { className: string; property: string; value: string; children?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    ref.current?.style.setProperty(property, value);
  }, [property, value]);
  return (
    <span ref={ref} className={className}>
      {children}
    </span>
  );
}

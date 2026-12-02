"use client";

import { useEffect, useId, useState } from "react";

/**
 * Re-tint the drafts' C4 classDefs (default mermaid C4 blue ramp) to the AA
 * brand palette, centralized here so the markdown content stays untouched.
 * Keeps the C4 depth hierarchy: person/external → neutral, system → purple-light
 * (ink text on the light fill), container → brand-purple, component → purple-dark.
 */
const CLASSDEF_RETINT: [RegExp, string][] = [
  [/classDef\s+person\s+[^;\n]*/g, "classDef person fill:#777777,color:#FFFFFF,stroke:#5E5E5E"],
  [/classDef\s+external\s+[^;\n]*/g, "classDef external fill:#777777,color:#FFFFFF,stroke:#5E5E5E"],
  [/classDef\s+system\s+[^;\n]*/g, "classDef system fill:#C394FF,color:#1F1F1F,stroke:#8842FD"],
  [/classDef\s+container\s+[^;\n]*/g, "classDef container fill:#8842FD,color:#FFFFFF,stroke:#741A66"],
  [/classDef\s+component\s+[^;\n]*/g, "classDef component fill:#741A66,color:#FFFFFF,stroke:#5A1250"],
];

function retint(chart: string): string {
  let out = chart;
  for (const [re, rep] of CLASSDEF_RETINT) out = out.replace(re, rep);
  return out;
}

/**
 * Renders a mermaid diagram (C4 architecture views) client-side, re-tinted to
 * the brand palette. Re-renders on theme change to keep edges/labels legible.
 */
export function Mermaid({ chart }: { chart: string }) {
  const rawId = useId();
  const id = "mermaid-" + rawId.replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState<string>("");
  const [error, setError] = useState<string>("");

  useEffect(() => {
    let active = true;

    async function render() {
      const { default: mermaid } = await import("mermaid");
      const dark = document.documentElement.classList.contains("dark");
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "loose",
        theme: "base",
        fontFamily: "var(--font-sans)",
        // Do not inject mermaid's own error SVG into the DOM on parse failure —
        // we render our own fallback (prevents the leaked floating error element).
        suppressErrorRendering: true,
        themeVariables: {
          background: "transparent",
          lineColor: dark ? "#A1A1A6" : "#4E4E4E",
          textColor: dark ? "#ECECEE" : "#1F1F1F",
          primaryTextColor: "#ffffff",
          mainBkg: dark ? "#1F1F23" : "#F4F4F5",
          edgeLabelBackground: dark ? "#161618" : "#FAFAFA",
        },
      });
      try {
        const { svg: out } = await mermaid.render(id, retint(chart.trim()));
        if (active) {
          setSvg(out);
          setError("");
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "Diagram failed to render");
      } finally {
        // Clean up any orphaned temp render node mermaid leaves on the body.
        document.querySelectorAll(`#${id}, #d${id}`).forEach((el) => el.remove());
      }
    }

    render();

    const observer = new MutationObserver(() => render());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      active = false;
      observer.disconnect();
    };
  }, [chart, id]);

  if (error) {
    return (
      <pre className="mermaid-error" role="img" aria-label="Diagram source">
        {chart.trim()}
      </pre>
    );
  }

  return (
    <div
      className="mermaid-diagram"
      role="img"
      aria-label="Architecture diagram"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

import type { ReactNode } from "react";
import { Info, Lightbulb, TriangleAlert, CircleX } from "lucide-react";

type CalloutKind = "note" | "tip" | "warning" | "danger";

const ICONS = {
  note: Info,
  tip: Lightbulb,
  warning: TriangleAlert,
  danger: CircleX,
} as const;

const LABELS: Record<CalloutKind, string> = {
  note: "Note",
  tip: "Tip",
  warning: "Warning",
  danger: "Danger",
};

export function Callout({
  kind = "note",
  title,
  children,
}: {
  kind?: CalloutKind;
  title?: string;
  children: ReactNode;
}) {
  const Icon = ICONS[kind];
  return (
    <div className={`callout callout-${kind}`} role="note">
      <span className="callout-icon" aria-hidden>
        <Icon size={18} />
      </span>
      <div className="callout-body">
        <span className="sr-only">{LABELS[kind]}: </span>
        {title ? <p className="callout-title">{title}</p> : null}
        {children}
      </div>
    </div>
  );
}

/** Markdown blockquotes render as a clean info callout (drafts use them for notes). */
export function Blockquote({ children }: { children: ReactNode }) {
  return <Callout kind="note">{children}</Callout>;
}

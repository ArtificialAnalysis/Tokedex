"use client";

import { useId, useRef, useState, type ReactNode } from "react";

export type SamplePanel = {
  id: string;
  label: string;
  /** One line under the switch that says what the sample shows. */
  caption: string;
  content: ReactNode;
};

/**
 * The home page's sample switch: one panel per way of using the product. The
 * first panel is the one a reader without scripts sees.
 */
export function SampleSwitch({ panels, label }: { panels: SamplePanel[]; label: string }) {
  const [active, setActive] = useState(panels[0].id);
  const tablist = useRef<HTMLDivElement>(null);
  const uid = useId();

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const index = panels.findIndex((panel) => panel.id === active);
    const next = (index + (event.key === "ArrowRight" ? 1 : panels.length - 1)) % panels.length;
    setActive(panels[next].id);
    tablist.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  }

  return (
    <div className="sample-switch">
      <div className="sample-switch-tabs" role="tablist" aria-label={label} ref={tablist} onKeyDown={onKeyDown}>
        {panels.map((panel) => (
          <button
            key={panel.id}
            type="button"
            role="tab"
            id={`${uid}-tab-${panel.id}`}
            aria-controls={`${uid}-panel-${panel.id}`}
            aria-selected={panel.id === active}
            tabIndex={panel.id === active ? 0 : -1}
            className="sample-switch-tab"
            onClick={() => setActive(panel.id)}
          >
            {panel.label}
          </button>
        ))}
      </div>
      {panels.map((panel) => (
        <div
          key={panel.id}
          role="tabpanel"
          id={`${uid}-panel-${panel.id}`}
          aria-labelledby={`${uid}-tab-${panel.id}`}
          hidden={panel.id !== active}
          className="sample-switch-panel"
        >
          <p className="sample-switch-caption">{panel.caption}</p>
          {panel.content}
        </div>
      ))}
    </div>
  );
}

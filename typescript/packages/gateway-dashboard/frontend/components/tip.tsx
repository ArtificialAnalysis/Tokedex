// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * A button and the tooltip that describes it. The tooltip shows while the
 * pointer rests on the button or keyboard focus reaches it, and a tap opens it
 * on a touch screen; moving away, Escape, or a tap elsewhere closes it. Its
 * text describes the button through `aria-describedby`, so a screen reader
 * reads it whether or not it is shown. `inline` sizes it to its text, for a
 * tip inside a table cell.
 */
export function Tip({ id, toggle, label, inline = false, children }: {
  id: string;
  toggle: ReactNode;
  /** The button's accessible name, when `toggle` has no text of its own. */
  label?: string;
  inline?: boolean;
  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const wrapper = useRef<HTMLDivElement & HTMLSpanElement>(null);
  // Inline, inside phrasing content such as a table cell's status, it is made of spans.
  const Box = inline ? 'span' : 'div';
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = hovered || focused;
  useEffect(() => () => clearTimeout(leaving.current), []);
  useEffect(() => {
    if (!open) return;
    function close() {
      clearTimeout(leaving.current);
      setHovered(false);
      setFocused(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') close();
    }
    function onPointer(event: PointerEvent) {
      if (!wrapper.current?.contains(event.target as Node)) close();
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);
  return (
    <Box
      ref={wrapper}
      className={inline ? 'tip-wrap tip-inline' : 'tip-wrap'}
      onMouseEnter={() => {
        clearTimeout(leaving.current);
        setHovered(true);
      }}
      // A moment's grace, so the pointer can cross from the button into the tip.
      onMouseLeave={() => {
        leaving.current = setTimeout(() => setHovered(false), 150);
      }}
      onFocus={(event) => {
        if ((event.target as Element).matches(':focus-visible')) setFocused(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <button type="button" className="tip-toggle" aria-label={label} aria-describedby={id} onClick={() => setHovered(true)}>
        {toggle}
      </button>
      <Box id={id} role="tooltip" className="tip" hidden={!open}>
        {children}
      </Box>
    </Box>
  );
}

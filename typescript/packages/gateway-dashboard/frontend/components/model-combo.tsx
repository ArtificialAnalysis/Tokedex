import { useLayoutEffect, useRef, useState } from 'react';

function revealOption(panel: HTMLDivElement, active: number) {
  const option = panel.children.item(active);
  if (!option) return;
  const panelRect = panel.getBoundingClientRect();
  const optionRect = option.getBoundingClientRect();
  const top = panelRect.top + panel.clientTop;
  const bottom = top + panel.clientHeight;
  // scrollIntoView can move the page and its surrounding panels as well.
  if (optionRect.top < top) panel.scrollTop -= top - optionRect.top;
  else if (optionRect.bottom > bottom) panel.scrollTop += optionRect.bottom - bottom;
}

export function ModelCombo({
  value,
  options,
  onChange,
}: {
  value: string;
  options: string[];
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState(false);
  const [active, setActive] = useState(-1);
  const activeOption = useRef(active);
  activeOption.current = active;
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const visible = filter
    ? options.filter((option) => option.toLowerCase().includes(value.toLowerCase()))
    : options;
  const inventory = JSON.stringify(visible);

  useLayoutEffect(() => {
    setActive(-1);
  }, [inventory]);

  useLayoutEffect(() => {
    if (!open) return;
    // Set geometry through the CSSOM, which the gateway CSP permits.
    const position = (event?: Event) => {
      // Scrolling the options does not change the anchor's geometry.
      if (event?.target === list.current) return;
      const rect = input.current?.getBoundingClientRect();
      const panel = list.current;
      if (!rect || !panel) return;
      const viewport = window.visualViewport;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportWidth = viewport?.width ?? document.documentElement.clientWidth;
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const margin = 8;
      const gap = 4;
      const width = Math.min(rect.width, Math.max(0, viewportWidth - margin * 2));
      const left = Math.max(
        viewportLeft + margin,
        Math.min(rect.left, viewportLeft + viewportWidth - margin - width),
      );
      panel.style.setProperty('left', `${left}px`);
      panel.style.setProperty('width', `${width}px`);

      const desiredHeight = Math.min(
        240,
        panel.scrollHeight + panel.offsetHeight - panel.clientHeight,
      );
      const below = Math.max(0, viewportTop + viewportHeight - margin - rect.bottom - gap);
      const above = Math.max(0, rect.top - gap - viewportTop - margin);
      const openAbove = below < desiredHeight && above > below;
      panel.style.setProperty('max-height', `${Math.min(240, openAbove ? above : below)}px`);
      const height = panel.getBoundingClientRect().height;
      const top = Math.max(
        viewportTop + margin,
        Math.min(
          openAbove ? rect.top - gap - height : rect.bottom + gap,
          viewportTop + viewportHeight - margin - height,
        ),
      );
      panel.style.setProperty('top', `${top}px`);
      revealOption(panel, activeOption.current);
    };
    const outside = (event: MouseEvent) => {
      if (
        !input.current?.contains(event.target as Node) &&
        !list.current?.contains(event.target as Node)
      ) {
        setOpen(false);
        setActive(-1);
      }
    };
    position();
    window.addEventListener('resize', position);
    window.visualViewport?.addEventListener('resize', position);
    window.visualViewport?.addEventListener('scroll', position);
    document.addEventListener('scroll', position, true);
    document.addEventListener('mousedown', outside);
    return () => {
      window.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('scroll', position);
      document.removeEventListener('scroll', position, true);
      document.removeEventListener('mousedown', outside);
    };
  }, [open, inventory]);

  useLayoutEffect(() => {
    const panel = list.current;
    if (open && panel) revealOption(panel, active);
  }, [active, open, inventory]);

  const close = () => {
    setOpen(false);
    setActive(-1);
  };
  const pick = (model: string) => {
    onChange(model);
    close();
    setFilter(false);
    input.current?.focus();
  };
  return (
    <div className="select pg-combo">
      <input
        ref={input}
        id="test-model"
        className="input"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-autocomplete="list"
        aria-controls="test-model-listbox"
        aria-describedby="pg-model-status"
        aria-activedescendant={
          open && visible[active] ? `model-option-${active}` : undefined
        }
        value={value}
        required
        autoComplete="off"
        placeholder="model id — type or pick"
        onClick={() => {
          setOpen(!open);
          setFilter(false);
          setActive(-1);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
          setFilter(true);
          setActive(-1);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            if (open) event.preventDefault();
            close();
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
            setActive((index) =>
              visible.length
                ? Math.max(0, Math.min(visible.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
                : -1,
            );
          }
          if (event.key === 'Enter' && open) {
            event.preventDefault();
            const model = visible[active];
            if (model) pick(model);
            else close();
          }
          if (event.key === 'Tab') close();
        }}
      />
      <div
        ref={list}
        id="test-model-listbox"
        className="pg-combo-list"
        role="listbox"
        aria-label="Configured models"
        hidden={!open}
      >
        {visible.map((model, index) => (
          <div
            id={`model-option-${index}`}
            key={model}
            role="option"
            aria-selected={index === active}
            className={`pg-combo-opt ${index === active ? 'active' : ''}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => pick(model)}
          >
            {model}
          </div>
        ))}
        {!visible.length && (
          <div className="pg-combo-empty">
            No matching models — type a custom id.
          </div>
        )}
      </div>
    </div>
  );
}

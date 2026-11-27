import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Icon } from "./Icon.tsx";

/** A modal sheet: bottom sheet on phones, a side panel on wide screens. */
export function Sheet({
  title,
  onClose,
  children,
  side = "right",
}: {
  title: string;
  onClose: () => void;
  children: ComponentChildren;
  side?: "left" | "right";
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // With sheets stacked, Escape closes only the top one.
      const roots = document.querySelectorAll(".sheet-root");
      if (roots[roots.length - 1] === ref.current?.closest(".sheet-root")) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, []);
  return (
    <div class="sheet-root">
      <div class="scrim" onClick={onClose} />
      <div class={`sheet ${side}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <div class="sheet-grab" aria-hidden="true" />
        <header class="sheet-head">
          <h2 class="sheet-title">{title}</h2>
          <button type="button" class="iconbtn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="sheet-body">{children}</div>
      </div>
    </div>
  );
}

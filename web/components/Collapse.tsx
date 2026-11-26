import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";

/** Animated expand and collapse. Content mounts on first open and stays mounted. */
export function Collapse({ open, children }: { open: boolean; children: ComponentChildren }) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  return (
    <div class={`collapse ${open ? "open" : ""}`}>
      <div class="collapse-in">{(mounted || open) && children}</div>
    </div>
  );
}

import { signal } from "@preact/signals";

/** Bumps when the effective light or dark theme may have changed. */
export const themeTick = signal(0);

export function isDark(): boolean {
  const t = document.documentElement.dataset.theme;
  if (t === "dark") return true;
  if (t === "light") return false;
  return matchMedia("(prefers-color-scheme: dark)").matches;
}

export function bumpTheme() {
  themeTick.value++;
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", bumpTheme);

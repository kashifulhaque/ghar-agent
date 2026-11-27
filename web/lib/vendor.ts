// Loads the vendor bundles in web/public/vendor/ by URL. The URL is a variable on purpose:
// the app bundler must not follow it (see web/vendor/build.ts).
import type { HighlighterCore } from "shiki/core";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (url: string): Promise<any> => import(/* @vite-ignore */ url);

export const loadShiki = (): Promise<{ create(): Promise<HighlighterCore> }> => load("/vendor/shiki.js");
export const loadKatex = (): Promise<{ default: typeof import("katex").default }> => load("/vendor/katex.js");
export const loadMermaid = (): Promise<{ default: typeof import("mermaid").default }> => load("/vendor/mermaid.js");
export const loadXterm = (): Promise<typeof import("../vendor/xterm.ts")> => load("/vendor/xterm.js");
export const loadNovnc = (): Promise<typeof import("../vendor/novnc.ts")> => load("/vendor/novnc.js");

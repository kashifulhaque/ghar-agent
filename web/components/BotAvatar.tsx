import { avatarSvg } from "../lib/avatar.ts";

/** A generated bot avatar. Decorative: the bot's name always sits beside it. */
export function BotAvatar({ seed, size = 20, class: cls = "" }: { seed: string; size?: number; class?: string }) {
  // The SVG string is built from numbers only; the seed never reaches the markup.
  return <span class={`avatar ${cls}`} style={{ width: `${size}px`, height: `${size}px` }} aria-hidden="true" dangerouslySetInnerHTML={{ __html: avatarSvg(seed) }} />;
}

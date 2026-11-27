// Generated bot avatars: a small, calm creature face drawn from a seed.
//
// Pure module. The seed only drives numbers (variant picks), so the SVG string never contains
// seed text and is safe to inject. Colors are CSS custom properties defined in styles.css
// (--av0 to --av9, --av-ink, --av-blush, --av-leaf); the hat is a deeper shade of the body, so the same avatar adapts to light and dark.
//
// Drawing space is 64 x 64. The body sits at x 8-56, y 12-58 and leaves headroom for accents.

export const AVATAR_COLORS = 10;
export const AVATAR_BODIES = ["squircle", "circle", "blob", "hexagon"] as const;
export const AVATAR_EYES = ["dots", "ovals", "happy", "sleepy", "cyclops", "sparkle"] as const;
export const AVATAR_MOUTHS = ["smile", "small-o", "flat", "cat", "none"] as const;
export const AVATAR_ACCENTS = ["none", "antenna", "cat-ears", "round-ears", "blush", "sprout", "beanie"] as const;

type Body = (typeof AVATAR_BODIES)[number];
type Eyes = (typeof AVATAR_EYES)[number];
type Mouth = (typeof AVATAR_MOUTHS)[number];
type Accent = (typeof AVATAR_ACCENTS)[number];

export interface AvatarSpec {
  color: number;
  body: Body;
  flip: boolean;
  eyes: Eyes;
  mouth: Mouth;
  accent: Accent;
}

// ---- seeded PRNG: xmur3 string hash feeding mulberry32 ----

function hashSeed(seed: string): number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

function prng(seed: string): () => number {
  let a = hashSeed(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A short random seed for a new avatar. */
export function randomSeed(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 8);
}

/** Decides every variant from the seed. Exported for tests and the preview grid. */
export function avatarSpec(seed: string): AvatarSpec {
  const rng = prng(seed);
  const pick = <T,>(list: readonly T[]) => list[Math.floor(rng() * list.length)]!;
  const color = Math.floor(rng() * AVATAR_COLORS);
  const body = pick(AVATAR_BODIES);
  const flip = rng() < 0.5;
  const eyes = pick(AVATAR_EYES);
  let mouth = pick(AVATAR_MOUTHS);
  // "none" twice in the accent list: most bots stay plain, so the accents feel special.
  const accent = pick<Accent>(["none", "none", "antenna", "cat-ears", "round-ears", "blush", "sprout", "beanie"]);
  // Avoid combinations that read as blank or deadpan.
  if (eyes === "sleepy" && (mouth === "flat" || mouth === "none")) mouth = "smile";
  if (eyes === "cyclops" && mouth === "none") mouth = "small-o";
  if (eyes === "sparkle" && mouth === "flat") mouth = "cat";
  return { color, body, flip, eyes, mouth, accent };
}

const n = (v: number) => String(Math.round(v * 100) / 100);
const INK = "var(--av-ink)";
const stroke = (d: string, w = 3.4) =>
  `<path d="${d}" fill="none" stroke="${INK}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const dot = (cx: number, cy: number, r: number, fill = INK, extra = "") => `<circle cx="${n(cx)}" cy="${n(cy)}" r="${r}" fill="${fill}"${extra}/>`;

function bodyShape(body: Body, flip: boolean, fill: string): string {
  const f = `fill="${fill}"`;
  switch (body) {
    case "squircle":
      return `<rect x="9" y="12" width="46" height="46" rx="17" ${f}/>`;
    case "circle":
      return `<circle cx="32" cy="35" r="23.5" ${f}/>`;
    case "hexagon": {
      // Flat-top hexagon with round joins: inset the polygon and stroke it in the fill color.
      const pts = "53,35 42.5,53.2 21.5,53.2 11,35 21.5,16.8 42.5,16.8";
      return `<polygon points="${pts}" ${f} stroke="${fill}" stroke-width="7" stroke-linejoin="round"/>`;
    }
    case "blob": {
      const d = "M32 12C44 11 52 18 53.5 30C55 42 55 56 40 58C30 59.5 22 59 15 56C8 52 8 40 10 29C12 18 20 12 32 12Z";
      return `<path d="${d}" ${f}${flip ? ' transform="translate(64 0) scale(-1 1)"' : ""}/>`;
    }
  }
}

const EX = 9.5; // eye offset from the center line
const EY = 33;
const MY = 46;

function eyes(kind: Eyes): string {
  const l = 32 - EX;
  const r = 32 + EX;
  const glint = (x: number, y: number, rr: number) => dot(x, y, rr, "#fff", ' fill-opacity="0.85"');
  switch (kind) {
    case "dots":
      return dot(l, EY, 3.7) + dot(r, EY, 3.7) + glint(l + 1.2, EY - 1.3, 1) + glint(r + 1.2, EY - 1.3, 1);
    case "ovals":
      return (
        `<ellipse cx="${l}" cy="${EY}" rx="3.2" ry="4.8" fill="${INK}"/><ellipse cx="${r}" cy="${EY}" rx="3.2" ry="4.8" fill="${INK}"/>` +
        glint(l + 1, EY - 2, 1) +
        glint(r + 1, EY - 2, 1)
      );
    case "happy":
      return stroke(`M${l - 4.3} ${EY + 2.2}Q${l} ${EY - 4.6} ${l + 4.3} ${EY + 2.2}`) + stroke(`M${r - 4.3} ${EY + 2.2}Q${r} ${EY - 4.6} ${r + 4.3} ${EY + 2.2}`);
    case "sleepy":
      return stroke(`M${l - 4.5} ${EY}H${l + 4.5}`) + stroke(`M${r - 4.5} ${EY}H${r + 4.5}`);
    case "cyclops":
      return dot(32, EY - 1, 6.8) + glint(34.2, EY - 3.4, 1.9);
    case "sparkle": {
      const star = (x: number, y: number) =>
        `<path d="M${x} ${y - 6}Q${x + 1.1} ${y - 1.1} ${x + 6} ${y}Q${x + 1.1} ${y + 1.1} ${x} ${y + 6}Q${x - 1.1} ${y + 1.1} ${x - 6} ${y}Q${x - 1.1} ${y - 1.1} ${x} ${y - 6}Z" fill="${INK}"/>`;
      return star(l, EY) + star(r, EY);
    }
  }
}

function mouth(kind: Mouth): string {
  switch (kind) {
    case "smile":
      return stroke(`M26.5 ${MY - 1}Q32 ${MY + 5.5} 37.5 ${MY - 1}`);
    case "small-o":
      return `<ellipse cx="32" cy="${MY + 0.5}" rx="2.6" ry="3.1" fill="none" stroke="${INK}" stroke-width="3"/>`;
    case "flat":
      return stroke(`M28 ${MY + 0.5}H36`);
    case "cat":
      return stroke(`M25.5 ${MY - 1}Q28.7 ${MY + 4} 32 ${MY - 0.5}Q35.3 ${MY + 4} 38.5 ${MY - 1}`, 3);
    case "none":
      return "";
  }
}

/** Parts drawn before the body, so the body covers their roots. */
function behind(accent: Accent): string {
  switch (accent) {
    case "antenna":
      return stroke("M32 18V8", 2.8) + dot(32, 6.5, 3.4);
    case "cat-ears":
      return (
        `<path d="M10 27L13.5 8L29 16Z" fill="var(--av-bg)" stroke="var(--av-bg)" stroke-width="4" stroke-linejoin="round"/>` +
        `<path d="M54 27L50.5 8L35 16Z" fill="var(--av-bg)" stroke="var(--av-bg)" stroke-width="4" stroke-linejoin="round"/>`
      );
    case "round-ears":
      return `<circle cx="16" cy="18" r="7" fill="var(--av-bg)"/><circle cx="48" cy="18" r="7" fill="var(--av-bg)"/>`;
    case "sprout":
      return (
        `<path d="M32 18V9" fill="none" stroke="var(--av-leaf)" stroke-width="2.6" stroke-linecap="round"/>` +
        `<path d="M32 10C32 4.5 36.5 2.5 42 3.5C42 8.5 37.5 11 32 10Z" fill="var(--av-leaf)"/>` +
        `<path d="M32 12C32 7.5 28 5.5 23 6.5C23 10.5 27 13 32 12Z" fill="var(--av-leaf)"/>`
      );
    default:
      return "";
  }
}

/** Parts drawn over the body. */
function front(accent: Accent): string {
  switch (accent) {
    case "blush":
      return (
        `<ellipse cx="15.5" cy="41.5" rx="4.4" ry="3" fill="var(--av-blush)" fill-opacity="0.6"/>` +
        `<ellipse cx="48.5" cy="41.5" rx="4.4" ry="3" fill="var(--av-blush)" fill-opacity="0.6"/>`
      );
    case "cat-ears":
      // Inner ear tint.
      return (
        `<path d="M13.8 15.5L14.6 22.5L21.5 18.8Z" fill="var(--av-blush)" fill-opacity="0.55" transform="translate(-1.4 -0.5)"/>` +
        `<path d="M50.2 15.5L49.4 22.5L42.5 18.8Z" fill="var(--av-blush)" fill-opacity="0.55" transform="translate(1.4 -0.5)"/>`
      );
    case "beanie":
      return (
        `<path d="M17 22C17 9 47 9 47 22Z" fill="var(--av-hat)" stroke="var(--av-hat)" stroke-width="2" stroke-linejoin="round"/>` +
        `<rect x="14.5" y="20.5" width="35" height="5.5" rx="2.75" fill="var(--av-hat)"/>` +
        `<circle cx="32" cy="8.5" r="3.2" fill="var(--av-hat)"/>`
      );
    default:
      return "";
  }
}

const cache = new Map<string, string>();

/** The avatar as an SVG string. Deterministic for a given seed. */
export function avatarSvg(seed: string): string {
  const hit = cache.get(seed);
  if (hit) return hit;
  const s = avatarSpec(seed);
  const bg = `var(--av${s.color})`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="100%" height="100%" focusable="false" aria-hidden="true" style="--av-bg:${bg};--av-hat:color-mix(in srgb,${bg} 58%,var(--av-ink))">` +
    behind(s.accent) +
    bodyShape(s.body, s.flip, bg) +
    front(s.accent) +
    eyes(s.eyes) +
    mouth(s.mouth) +
    `</svg>`;
  if (cache.size > 500) cache.clear();
  cache.set(seed, svg);
  return svg;
}

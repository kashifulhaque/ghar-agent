import { describe, expect, test } from "bun:test";
import { AVATAR_ACCENTS, AVATAR_BODIES, AVATAR_COLORS, AVATAR_EYES, AVATAR_MOUTHS, avatarSpec, avatarSvg, randomSeed } from "./avatar.ts";

describe("avatarSvg", () => {
  test("is deterministic for a seed", () => {
    expect(avatarSvg("homelab")).toBe(avatarSvg("homelab"));
    expect(avatarSpec("homelab")).toEqual(avatarSpec("homelab"));
  });


  test("covers every variant over many seeds", () => {
    const specs = Array.from({ length: 800 }, (_, i) => avatarSpec(`s${i}`));
    expect(new Set(specs.map((s) => s.body)).size).toBe(AVATAR_BODIES.length);
    expect(new Set(specs.map((s) => s.eyes)).size).toBe(AVATAR_EYES.length);
    expect(new Set(specs.map((s) => s.mouth)).size).toBe(AVATAR_MOUTHS.length);
    expect(new Set(specs.map((s) => s.accent)).size).toBe(AVATAR_ACCENTS.length);
    expect(new Set(specs.map((s) => s.color)).size).toBe(AVATAR_COLORS);
  });

  test("never puts the seed in the markup", () => {
    const svg = avatarSvg('"><script>alert(1)</script>');
    expect(svg).not.toContain("script");
    expect(svg.startsWith("<svg")).toBe(true);
  });

});

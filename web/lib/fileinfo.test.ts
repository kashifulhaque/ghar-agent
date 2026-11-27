import { describe, expect, test } from "bun:test";
import { crumbsFor, extOf, fileUrl, fmtSize, langFor, looksLikeText, previewKind } from "./fileinfo.ts";

describe("previewKind", () => {
  test("sorts files by how the preview shows them", () => {
    expect(previewKind("photo.JPG")).toBe("image");
    expect(previewKind("logo.svg")).toBe("image");
    expect(previewKind("manual.pdf")).toBe("pdf");
    expect(previewKind("README.md")).toBe("markdown");
    expect(previewKind("main.ts")).toBe("text");
    expect(previewKind("Makefile")).toBe("text");
    expect(previewKind(".env")).toBe("text");
    expect(previewKind("backup.tar")).toBe("none");
    expect(previewKind("movie.mp4")).toBe("none");
  });
});

describe("helpers", () => {
  test("finds extensions and languages", () => {
    expect(extOf("a.tar.GZ")).toBe("gz");
    expect(extOf(".gitignore")).toBe("");
    expect(langFor("app.tsx")).toBe("tsx");
    expect(langFor(".zshrc")).toBe("bash");
    expect(langFor("notes.txt")).toBe("");
  });

  test("formats sizes", () => {
    expect(fmtSize(0)).toBe("0 B");
    expect(fmtSize(1536)).toBe("1.5 KB");
    expect(fmtSize(200 * 1024)).toBe("200 KB");
    expect(fmtSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  test("tells text from binary", () => {
    expect(looksLikeText(new TextEncoder().encode("héllo\n"))).toBe(true);
    expect(looksLikeText(new Uint8Array([0x68, 0, 0x69]))).toBe(false);
    expect(looksLikeText(new Uint8Array([0xff, 0xfe, 0xfd]))).toBe(false);
  });

  test("encodes file URLs", () => {
    expect(fileUrl("/a b/c&d.txt")).toBe("/api/browse/file?path=%2Fa%20b%2Fc%26d.txt");
    expect(fileUrl("/x", true)).toBe("/api/browse/file?path=%2Fx&download=1");
  });
});

describe("crumbsFor", () => {
  const shortcuts = [
    { label: "Home", path: "/var/home/ifkash" },
    { label: "Workspace", path: "/var/home/ifkash/claude-bot/workspace" },
  ];
  test("starts at Home and links every crumb", () => {
    const c = crumbsFor("/var/home/ifkash/projects/app", shortcuts);
    expect(c.map((x) => x.label)).toEqual(["Home", "projects", "app"]);
    expect(c.at(-1)?.path).toBe("/var/home/ifkash/projects/app");
    expect(c.every((x) => x.link)).toBe(true);
  });
  test("starts at the Workspace inside the code folder", () => {
    const c = crumbsFor("/var/home/ifkash/claude-bot/workspace/bots", shortcuts);
    expect(c.map((x) => x.label)).toEqual(["Workspace", "bots"]);
  });
  test("shows the whole path without a link when no root contains it", () => {
    expect(crumbsFor("/srv/x", shortcuts)).toEqual([{ label: "/srv/x", path: "/srv/x", link: false }]);
  });
});

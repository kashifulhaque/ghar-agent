import { describe, expect, test } from "bun:test";
import { shortPath, tildePath } from "./folders.ts";

describe("tildePath", () => {
  test("replaces the home folder, including the Bazzite and macOS spellings", () => {
    expect(tildePath("/home/ifkash/projects/app")).toBe("~/projects/app");
    expect(tildePath("/var/home/ifkash/projects/app")).toBe("~/projects/app");
    expect(tildePath("/Users/ifkash")).toBe("~");
    expect(tildePath("/srv/data")).toBe("/srv/data");
  });
});

describe("shortPath", () => {

  test("keeps the last two folders of a long path, then the last one", () => {
    expect(shortPath("/home/ifkash/work/clients/acme/website")).toBe("…/acme/website");
    expect(shortPath("/home/ifkash/a-very-long-folder-name/another-long-folder-name")).toBe("…/another-long-folder-name");
  });
});

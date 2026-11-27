const ESC = 0x1b;
const BEL = 0x07;
const MAX_OSC_BYTES = 1024;
const MAX_TITLE_CHARS = 100;

type State = "text" | "esc" | "osc" | "oscEsc";

/**
 * Finds window titles in terminal output. Shells set them with OSC 0 or OSC 2:
 * `ESC ] 0 ; title BEL` or `ESC ] 2 ; title ESC \`. State carries across chunks.
 */
export class OscTitleParser {
  private state: State = "text";
  private body: number[] = [];
  private decoder = new TextDecoder("utf-8", { fatal: false });

  /** Returns the titles that completed in this chunk, in order. */
  push(chunk: Uint8Array): string[] {
    const titles: string[] = [];
    for (const byte of chunk) {
      switch (this.state) {
        case "text":
          if (byte === ESC) this.state = "esc";
          break;
        case "esc":
          if (byte === 0x5d) {
            this.state = "osc";
            this.body = [];
          } else this.state = byte === ESC ? "esc" : "text";
          break;
        case "osc":
          if (byte === BEL) this.finish(titles);
          else if (byte === ESC) this.state = "oscEsc";
          else if (this.body.length >= MAX_OSC_BYTES) this.state = "text";
          else this.body.push(byte);
          break;
        case "oscEsc":
          if (byte === 0x5c) this.finish(titles);
          else this.state = byte === 0x5d ? "osc" : "text";
          if (byte === 0x5d) this.body = [];
          break;
      }
    }
    return titles;
  }

  private finish(titles: string[]): void {
    this.state = "text";
    const text = this.decoder.decode(Uint8Array.from(this.body));
    this.body = [];
    const m = /^([02]);([\s\S]*)$/.exec(text);
    if (!m) return;
    const title = cleanTitle(m[2]!);
    if (title) titles.push(title);
  }
}

/** Removes control characters and limits the length. */
export function cleanTitle(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to remove them.
  return Array.from(raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()).slice(0, MAX_TITLE_CHARS).join("");
}

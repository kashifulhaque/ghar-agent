import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { UserError } from "./errors.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db/store.ts";
import type { Attachment } from "./shared/protocol.ts";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 5;

export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Identifies an image by its first bytes. The client's MIME header isn't trusted. */
export function sniffImage(b: Uint8Array): ImageMime | null {
  const starts = (sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

export function sanitizeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .replace(/^[.\s]+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-100);
  return clean === "" ? "file" : clean;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: ImageMime; data: string } };

export class UploadService {
  readonly root: string;

  constructor(
    cfg: Pick<Config, "workspaceDir">,
    private store: Store,
  ) {
    this.root = join(cfg.workspaceDir, "uploads");
  }

  /** Validates and stores one uploaded file for a conversation. */
  async save(conversationId: string, file: File): Promise<Attachment> {
    if (!this.store.getConversation(conversationId)) throw new UserError("That conversation doesn't exist.");
    if (file.size > MAX_UPLOAD_BYTES) throw new UserError("The file is larger than 25 MB.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > MAX_UPLOAD_BYTES) throw new UserError("The file is larger than 25 MB.");

    const imageMime = sniffImage(bytes);
    const claimed = /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type.toLowerCase() : "application/octet-stream";
    const kind = imageMime ? "image" : "file";
    // An image's type comes from its bytes. A non-image never gets an image type.
    const mime = imageMime ?? (claimed.startsWith("image/") ? "application/octet-stream" : claimed);

    const id = crypto.randomUUID();
    const name = sanitizeName(file.name);
    const dir = join(this.root, conversationId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(this.root, 0o700);
    chmodSync(dir, 0o700);
    const path = join(dir, `${id}-${name}`);
    writeFileSync(path, bytes, { mode: 0o600 });
    chmodSync(path, 0o600);

    const attachment: Attachment = { id, name: file.name.slice(0, 200) || name, mime, size: bytes.length, kind, path };
    this.store.insertUpload(conversationId, attachment);
    return attachment;
  }

  /** Stores bytes the server made, such as a screenshot from a tool, as an upload of the conversation. */
  saveGenerated(conversationId: string, name: string, bytes: Uint8Array): Attachment {
    const imageMime = sniffImage(bytes);
    const id = crypto.randomUUID();
    const clean = sanitizeName(name);
    const dir = join(this.root, conversationId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(this.root, 0o700);
    chmodSync(dir, 0o700);
    const path = join(dir, `${id}-${clean}`);
    writeFileSync(path, bytes, { mode: 0o600 });
    chmodSync(path, 0o600);
    const attachment: Attachment = {
      id,
      name: clean,
      mime: imageMime ?? "application/octet-stream",
      size: bytes.length,
      kind: imageMime ? "image" : "file",
      path,
    };
    this.store.insertUpload(conversationId, attachment);
    return attachment;
  }

  /** Deletes a conversation's uploaded files from disk. The upload rows go with the conversation. */
  removeFiles(conversationId: string): void {
    // The ID names the folder, so refuse anything that isn't a plain name.
    if (!/^[A-Za-z0-9-]{1,100}$/.test(conversationId)) return;
    rmSync(join(this.root, conversationId), { recursive: true, force: true });
  }

  /** Returns the upload when it exists and its file is inside the uploads folder. */
  find(id: string): (Attachment & { conversationId: string }) | null {
    const upload = this.store.getUpload(id);
    if (!upload) return null;
    try {
      if (!realpathSync(upload.path).startsWith(realpathSync(this.root) + sep)) return null;
    } catch {
      return null;
    }
    return upload;
  }

  /** Resolves attachment IDs for a conversation. Any ID from another conversation is an error. */
  resolve(conversationId: string, ids: string[]): Attachment[] {
    const seen = new Set<string>();
    const out: Attachment[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const upload = this.find(id);
      if (!upload || upload.conversationId !== conversationId) throw new UserError("An attachment wasn't found.");
      const { conversationId: _owner, ...attachment } = upload;
      out.push(attachment);
    }
    return out;
  }

  /**
   * Builds the user message content. Images become base64 image blocks before the text. Other files
   * are listed in a trailer so Claude reads them with the Read tool.
   */
  buildContent(text: string, attachments: Attachment[]): string | ContentBlock[] {
    const images = attachments.filter((a) => a.kind === "image");
    const files = attachments.filter((a) => a.kind === "file");
    if (images.length > MAX_IMAGES) throw new UserError(`You can attach at most ${MAX_IMAGES} images to one message.`);
    for (const img of images) {
      if (img.size > MAX_IMAGE_BYTES) throw new UserError(`"${img.name}" is larger than 5 MB. Attach a smaller image.`);
    }
    let body = text;
    if (files.length > 0) {
      const list = files.map((f) => `- ${f.path} (${f.name}, ${formatSize(f.size)})`).join("\n");
      body = `${body}${body ? "\n\n" : ""}Attached files:\n${list}`;
    }
    if (images.length === 0) return body;
    const blocks: ContentBlock[] = images.map((img) => ({
      type: "image",
      source: { type: "base64", media_type: img.mime as ImageMime, data: readFileSync(img.path).toString("base64") },
    }));
    if (body.trim() !== "") blocks.push({ type: "text", text: body });
    return blocks;
  }
}

import type { Attachment } from "../../src/shared/protocol.ts";
import { lightbox } from "../lib/store.ts";
import { Icon } from "./Icon.tsx";

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function previewUrl(a: Attachment): string {
  return `/api/uploads/${encodeURIComponent(a.id)}`;
}

/** Attachments shown inside a sent message: image thumbnails and file chips. */
export function AttachmentList({ items }: { items: Attachment[] }) {
  return (
    <div class="atts">
      {items.map((a) =>
        a.kind === "image" ? (
          <button
            key={a.id}
            type="button"
            class="thumb"
            aria-label={`Open image ${a.name}`}
            onClick={() => (lightbox.value = { src: previewUrl(a), name: a.name })}
          >
            <img src={previewUrl(a)} alt={a.name} loading="lazy" />
          </button>
        ) : (
          <a key={a.id} class="chipfile" href={previewUrl(a)} download={a.name}>
            <Icon name="file" size={15} />
            <span class="chipfile-n">{a.name}</span>
            <span class="num chipfile-s">{fmtSize(a.size)}</span>
          </a>
        ),
      )}
    </div>
  );
}

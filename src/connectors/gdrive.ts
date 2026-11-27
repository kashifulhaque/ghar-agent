// Google Drive connector: find, read, create, update, share, and trash files.
import { z } from "zod";
import {
  clip,
  fail,
  formatDateTime,
  formatSize,
  googleWhoAmI,
  lines,
  ok,
  oneLine,
  requestJson,
  requestText,
} from "./http.ts";
import { type ConnectorContext, type ConnectorDef, defineTool } from "./types.ts";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const SERVICE = "Google Drive";
const DOC = "application/vnd.google-apps.document";
const SHEET = "application/vnd.google-apps.spreadsheet";
const SLIDES = "application/vnd.google-apps.presentation";
const FOLDER = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,name,mimeType,modifiedTime,size,owners(emailAddress),webViewLink,parents,trashed";
/** The largest non-Google file read_file downloads. */
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  owners?: { emailAddress?: string }[];
  webViewLink?: string;
  parents?: string[];
  trashed?: boolean;
}

const shared = { supportsAllDrives: true };

function meta(ctx: ConnectorContext, id: string, fields = FILE_FIELDS) {
  return requestJson<DriveFile>(ctx, `${API}/files/${encodeURIComponent(id)}`, {
    service: SERVICE,
    params: { fields, ...shared },
  });
}

const kind = (mime: string) =>
  mime === FOLDER ? "folder" : mime === DOC ? "Doc" : mime === SHEET ? "Sheet" : mime === SLIDES ? "Slides" : mime;

function fileLine(f: DriveFile, tz: string): string {
  return `${f.id} | ${f.name} | ${kind(f.mimeType)}${f.size ? `, ${formatSize(f.size)}` : ""} | modified ${formatDateTime(f.modifiedTime, tz)}${f.owners?.[0]?.emailAddress ? ` | owner ${f.owners[0].emailAddress}` : ""}`;
}

/** Quotes a string for a Drive query. */
const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** True when the text already looks like Drive query syntax rather than words to find. */
function looksLikeQuery(s: string): boolean {
  return /\b(contains|in parents|in owners|in writers|in readers)\b|\b(name|mimeType|fullText|modifiedTime|trashed|starred|sharedWithMe)\s*(=|!=|<|>)|\bhas\s*\{/.test(s);
}

function isTextLike(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    /^application\/(json|xml|javascript|x-javascript|x-yaml|yaml|x-sh|sql|toml|x-ndjson|csv|x-ipynb\+json)$/.test(mime) ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  );
}

/** Builds a multipart/related upload body: JSON metadata, then the content. */
function multipart(metadata: unknown, contentType: string, content: string) {
  const boundary = `cb${crypto.randomUUID().replace(/-/g, "")}`;
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${contentType}; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
  return { body, headers: { "Content-Type": `multipart/related; boundary=${boundary}` } };
}

export const gdrive: ConnectorDef = {
  id: "gdrive",
  name: "Google Drive",
  description: "Find, read, create, share, and trash files in Drive.",
  provider: "google",
  scopes: ["openid", "email", "https://www.googleapis.com/auth/drive"],
  whoAmI: googleWhoAmI,
  tools: [
    defineTool({
      name: "search_files",
      description:
        "Search Drive. Plain words match file names and contents, for example \"quarterly budget\". Drive query syntax also works, for example \"mimeType = 'application/pdf' and modifiedTime > '2026-01-01T00:00:00'\" or \"'<folderId>' in parents\". Trashed files are excluded. Returns file IDs for the other tools.",
      risk: "read",
      schema: {
        query: z.string().describe("Words to find, or a Drive query."),
        max_results: z.number().int().min(1).max(50).default(15),
      },
      async handler({ query, max_results }, ctx) {
        const base = looksLikeQuery(query) ? `(${query})` : `(name contains ${q(query)} or fullText contains ${q(query)})`;
        const j = await requestJson<{ files?: DriveFile[] }>(ctx, `${API}/files`, {
          service: SERVICE,
          params: {
            q: `${base} and trashed = false`,
            pageSize: max_results,
            orderBy: "modifiedTime desc",
            fields: `files(${FILE_FIELDS})`,
            includeItemsFromAllDrives: true,
            ...shared,
          },
        });
        const files = j.files ?? [];
        return ok(files.length ? files.map((f) => fileLine(f, ctx.timeZone)).join("\n") : "No files matched.");
      },
    }),
    defineTool({
      name: "list_folder",
      description: 'List the files in a folder, newest first. Use folder_id "root" for My Drive.',
      risk: "read",
      schema: {
        folder_id: z.string().default("root"),
        max_results: z.number().int().min(1).max(100).default(30),
      },
      async handler({ folder_id, max_results }, ctx) {
        const j = await requestJson<{ files?: DriveFile[] }>(ctx, `${API}/files`, {
          service: SERVICE,
          params: {
            q: `${q(folder_id)} in parents and trashed = false`,
            pageSize: max_results,
            orderBy: "folder,modifiedTime desc",
            fields: `files(${FILE_FIELDS})`,
            includeItemsFromAllDrives: true,
            ...shared,
          },
        });
        const files = j.files ?? [];
        return ok(files.length ? files.map((f) => fileLine(f, ctx.timeZone)).join("\n") : "The folder is empty.");
      },
    }),
    defineTool({
      name: "get_file",
      description: "Get a file's metadata: name, type, size, owner, modified time, parent folders, and link. Doesn't read content; use read_file.",
      risk: "read",
      schema: { file_id: z.string() },
      async handler({ file_id }, ctx) {
        const f = await meta(ctx, file_id);
        return ok(
          lines(
            fileLine(f, ctx.timeZone),
            `Type: ${f.mimeType}`,
            f.parents?.length && `Parents: ${f.parents.join(", ")}`,
            f.trashed && "In the trash",
            f.webViewLink && `Link: ${f.webViewLink}`,
          ),
        );
      },
    }),
    defineTool({
      name: "read_file",
      description:
        "Read a file's text. Google Docs come back as Markdown, Sheets as CSV (first sheet only), Slides as plain text. Other files are downloaded when they're text (plain text, Markdown, CSV, JSON, code) and under 2 MB. Binary files such as PDFs, images, and Office files aren't readable and are refused.",
      risk: "read",
      schema: {
        file_id: z.string(),
        max_chars: z.number().int().min(1000).max(40_000).default(30_000).describe("Cut the text at this length."),
      },
      async handler({ file_id, max_chars }, ctx) {
        const f = await meta(ctx, file_id, "id,name,mimeType,size");
        const id = encodeURIComponent(f.id);
        const exportAs = f.mimeType === DOC ? "text/markdown" : f.mimeType === SHEET ? "text/csv" : f.mimeType === SLIDES ? "text/plain" : null;
        let text: string;
        if (exportAs) {
          text = await requestText(ctx, `${API}/files/${id}/export`, { service: SERVICE, params: { mimeType: exportAs } });
        } else if (f.mimeType.startsWith("application/vnd.google-apps.")) {
          return fail(`"${f.name}" is a ${kind(f.mimeType)} file, which can't be read as text. Open it at its link instead (get_file).`);
        } else if (!isTextLike(f.mimeType)) {
          return fail(`"${f.name}" is a binary file (${f.mimeType}, ${formatSize(f.size)}), so it can't be read as text.`);
        } else if (Number(f.size ?? 0) > MAX_DOWNLOAD_BYTES) {
          return fail(`"${f.name}" is ${formatSize(f.size)}, over the ${formatSize(MAX_DOWNLOAD_BYTES)} read limit.`);
        } else {
          text = await requestText(ctx, `${API}/files/${id}`, { service: SERVICE, params: { alt: "media", ...shared } });
        }
        return ok(`${f.name} (${kind(f.mimeType)})\n\n${clip(text, max_chars)}`);
      },
    }),
    defineTool({
      name: "create_file",
      description:
        "Create a new file from text. By default it's a plain text file; use a name ending in .md, .csv, .json, and so on for other text types. Set as_google_doc to convert Markdown or text into a Google Doc. Optionally put it in a folder.",
      risk: "write",
      schema: {
        name: z.string(),
        content: z.string().describe("The file's text."),
        folder_id: z.string().optional().describe("Parent folder ID. Default: My Drive root."),
        as_google_doc: z.boolean().default(false).describe("Convert the Markdown or text content to a Google Doc."),
      },
      title: (a) => `Create ${a.as_google_doc ? "Google Doc" : "file"} "${a.name}"${a.folder_id ? ` in folder ${a.folder_id}` : ""}`,
      async handler(a, ctx) {
        const type = a.as_google_doc ? "text/markdown" : /\.md$/i.test(a.name) ? "text/markdown" : /\.csv$/i.test(a.name) ? "text/csv" : /\.json$/i.test(a.name) ? "application/json" : "text/plain";
        const m = multipart({ name: a.name, parents: a.folder_id ? [a.folder_id] : undefined, mimeType: a.as_google_doc ? DOC : undefined }, type, a.content);
        const f = await requestJson<DriveFile>(ctx, `${UPLOAD}/files`, {
          service: SERVICE,
          method: "POST",
          body: m.body,
          headers: m.headers,
          params: { uploadType: "multipart", fields: FILE_FIELDS, ...shared },
        });
        return ok(`Created.\n${fileLine(f, ctx.timeZone)}${f.webViewLink ? `\nLink: ${f.webViewLink}` : ""}`);
      },
    }),
    defineTool({
      name: "update_file_content",
      description:
        "Replace the whole content of an existing text file with new text. It can't edit Google Docs, Sheets, or Slides, and it overwrites, so read the file first when you need to keep parts of it.",
      risk: "write",
      schema: {
        file_id: z.string(),
        content: z.string().describe("The new full content."),
        file_name: z.string().optional().describe("The file's name, shown on the approval card."),
      },
      title: (a) => `Overwrite content of ${a.file_name ? `"${a.file_name}"` : `file ${a.file_id}`}`,
      async handler(a, ctx) {
        const cur = await meta(ctx, a.file_id, "id,name,mimeType");
        if (cur.mimeType.startsWith("application/vnd.google-apps.")) {
          return fail(`"${cur.name}" is a ${kind(cur.mimeType)} file. Content updates work only for ordinary text files.`);
        }
        const m = multipart({}, cur.mimeType || "text/plain", a.content);
        const f = await requestJson<DriveFile>(ctx, `${UPLOAD}/files/${encodeURIComponent(a.file_id)}`, {
          service: SERVICE,
          method: "PATCH",
          body: m.body,
          headers: m.headers,
          params: { uploadType: "multipart", fields: FILE_FIELDS, ...shared },
        });
        return ok(`Updated.\n${fileLine(f, ctx.timeZone)}`);
      },
    }),
    defineTool({
      name: "share_file",
      description:
        "Give a person access to a file or folder. The owner approves each call. Role is reader, commenter, or writer. Set notify to email them.",
      risk: "sensitive",
      schema: {
        file_id: z.string(),
        email: z.string().describe("Who to share with."),
        role: z.enum(["reader", "commenter", "writer"]).default("reader"),
        notify: z.boolean().default(false).describe("Send the person an email notification."),
        file_name: z.string().optional().describe("The file's name, shown on the approval card."),
      },
      title: (a) => `Share ${a.file_name ? `"${a.file_name}"` : `file ${a.file_id}`} with ${a.email} as ${a.role}${a.notify ? " (emails them)" : ""}`,
      async handler(a, ctx) {
        await requestJson(ctx, `${API}/files/${encodeURIComponent(a.file_id)}/permissions`, {
          service: SERVICE,
          method: "POST",
          body: { type: "user", role: a.role, emailAddress: a.email },
          params: { sendNotificationEmail: a.notify, fields: "id", ...shared },
        });
        return ok(`Shared ${a.file_name ?? a.file_id} with ${a.email} as ${a.role}.`);
      },
    }),
    defineTool({
      name: "trash_file",
      description: "Move a file or folder to the Drive trash. It can be restored from there. The owner approves each call.",
      risk: "sensitive",
      schema: {
        file_id: z.string(),
        file_name: z.string().optional().describe("The file's name, shown on the approval card."),
      },
      title: (a) => `Trash ${a.file_name ? `"${a.file_name}"` : `file ${a.file_id}`}`,
      async handler({ file_id }, ctx) {
        const f = await requestJson<DriveFile>(ctx, `${API}/files/${encodeURIComponent(file_id)}`, {
          service: SERVICE,
          method: "PATCH",
          body: { trashed: true },
          params: { fields: "id,name", ...shared },
        });
        return ok(`Moved "${oneLine(f.name)}" to the trash.`);
      },
    }),
  ],
};

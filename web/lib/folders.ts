import type { FolderListing } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";

const HOME = /^(?:\/var)?\/home\/[^/]+|^\/Users\/[^/]+/;

/** Replaces the home folder with "~", for example "/var/home/ifkash/projects/app" becomes "~/projects/app". */
export function tildePath(path: string): string {
  const m = HOME.exec(path);
  return m ? `~${path.slice(m[0].length)}` || "~" : path;
}

/**
 * A short form of a folder path for a button: the whole path with "~" when it fits, else the last
 * two folders behind an ellipsis, else the last one.
 */
export function shortPath(path: string, max = 22): string {
  const full = tildePath(path);
  if (full.length <= max) return full;
  const parts = full.split("/").filter(Boolean);
  const two = `…/${parts.slice(-2).join("/")}`;
  if (parts.length > 2 && two.length <= max) return two;
  return `…/${parts.at(-1) ?? full}`;
}

/** What to list first: a path, the workspace, or (when omitted) the folder the last chat used. */
export type FolderStart = string | { workspace: true } | null | undefined;

/** Lists the subfolders of a folder. */
export function loadFolders(start?: FolderStart): Promise<FolderListing> {
  const query = typeof start === "string" ? `?path=${encodeURIComponent(start)}` : start ? "?start=workspace" : "";
  return api<FolderListing>("GET", `/api/folders${query}`);
}

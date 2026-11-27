import { signal } from "@preact/signals";
import type { BrowseEntry, BrowseListing } from "../../src/shared/protocol.ts";
import { api, ApiError } from "./api.ts";
import { fileUrl } from "./fileinfo.ts";
import { tildePath } from "./folders.ts";
import { openFiles, openHome, pendingCwd, showToast } from "./store.ts";

const HIDDEN_KEY = "files-show-hidden";

function readHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === "1";
  } catch {
    return false;
  }
}

/** The folder on screen, or null before the first load. */
export const listing = signal<BrowseListing | null>(null);
export const listError = signal<string | null>(null);
export const listLoading = signal(false);
/** The file open in the preview. */
export const selected = signal<BrowseEntry | null>(null);
export const showHidden = signal(readHidden());
export const filterText = signal("");
/** A line such as "Uploading 2 of 3", or null when no upload runs. */
export const uploadStatus = signal<string | null>(null);
/** The entry whose actions sheet is open. */
export const actionsFor = signal<BrowseEntry | null>(null);

export function setShowHidden(on: boolean) {
  showHidden.value = on;
  try {
    localStorage.setItem(HIDDEN_KEY, on ? "1" : "0");
  } catch {
    /* the preference just doesn't persist */
  }
}

let loadSeq = 0;

/**
 * Loads a folder into `listing`. With no path, the server picks one. When the server picked it, the URL
 * is updated in place so a reload and the back button both land on the same folder.
 */
export async function loadListing(path: string | null): Promise<void> {
  const seq = ++loadSeq;
  listLoading.value = true;
  try {
    const next = await api<BrowseListing>("GET", `/api/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`);
    if (seq !== loadSeq) return;
    listing.value = next;
    listError.value = null;
    if (next.path !== path) openFiles(next.path, { replace: true });
  } catch (e) {
    if (seq !== loadSeq) return;
    listing.value = null;
    listError.value = (e as Error).message;
  } finally {
    if (seq === loadSeq) listLoading.value = false;
  }
}

/** Reloads the folder on screen, keeping the preview and filter. */
export function reload(): Promise<void> {
  return loadListing(listing.value?.path ?? null);
}

/** Goes to a folder. Browser back returns to the one before. */
export function goTo(path: string) {
  filterText.value = "";
  selected.value = null;
  openFiles(path);
}

async function sendUpload(dir: string, file: File, overwrite: boolean): Promise<BrowseEntry> {
  const form = new FormData();
  form.set("file", file);
  const res = await fetch(`/api/browse/upload?path=${encodeURIComponent(dir)}${overwrite ? "&overwrite=1" : ""}`, {
    method: "POST",
    credentials: "same-origin",
    body: form,
  });
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      message = ((await res.json()) as { error?: string }).error ?? message;
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as BrowseEntry;
}

/** Uploads files into a folder one at a time. A name that already exists asks before it replaces the file. */
export async function uploadFiles(dir: string, files: File[]): Promise<void> {
  if (files.length === 0 || uploadStatus.value) return;
  let done = 0;
  try {
    for (const [i, file] of files.entries()) {
      uploadStatus.value = files.length > 1 ? `Uploading ${i + 1} of ${files.length}` : `Uploading ${file.name}`;
      try {
        await sendUpload(dir, file, false);
        done++;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && confirm(`"${file.name}" already exists here. Replace it?`)) {
          await sendUpload(dir, file, true);
          done++;
        } else if (e instanceof ApiError && e.status === 409) {
          continue;
        } else {
          throw e;
        }
      }
    }
  } catch (e) {
    showToast(`Couldn't upload. ${(e as Error).message}`, "error");
  } finally {
    uploadStatus.value = null;
    if (done > 0) showToast(done === 1 ? "Uploaded 1 file." : `Uploaded ${done} files.`);
    if (listing.value?.path === dir) await reload();
  }
}

/** Creates a folder in the folder on screen. Returns true when it worked. */
export async function makeFolder(dir: string, name: string): Promise<boolean> {
  try {
    await api<BrowseEntry>("POST", "/api/browse/mkdir", { path: `${dir === "/" ? "" : dir}/${name}` });
    await reload();
    return true;
  } catch (e) {
    showToast(`Couldn't create the folder. ${(e as Error).message}`, "error");
    return false;
  }
}

/** Renames an entry. Returns the new entry, or null on failure. */
export async function renameEntry(entry: BrowseEntry, name: string): Promise<BrowseEntry | null> {
  try {
    const next = await api<BrowseEntry>("POST", "/api/browse/rename", { path: entry.path, name });
    if (selected.value?.path === entry.path) selected.value = next;
    await reload();
    return next;
  } catch (e) {
    showToast(`Couldn't rename. ${(e as Error).message}`, "error");
    return null;
  }
}

/**
 * Deletes a file or folder after asking. A folder that has contents asks a second time before it
 * deletes everything in it. Returns true when the entry is gone.
 */
export async function deleteEntry(entry: BrowseEntry): Promise<boolean> {
  const noun = entry.isDir ? "folder" : "file";
  if (!confirm(`Delete the ${noun} "${entry.name}"? This can't be undone.`)) return false;
  const url = `/api/browse?path=${encodeURIComponent(entry.path)}`;
  try {
    try {
      await api("DELETE", url);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409 && entry.isDir)) throw e;
      if (!confirm(`"${entry.name}" has files in it. Delete the folder and everything in it? This can't be undone.`)) return false;
      await api("DELETE", `${url}&recursive=1`);
    }
  } catch (e) {
    showToast(`Couldn't delete. ${(e as Error).message}`, "error");
    return false;
  }
  if (selected.value?.path === entry.path) selected.value = null;
  showToast(`Deleted ${entry.name}.`);
  await reload();
  return true;
}

export async function copyPath(path: string) {
  try {
    await navigator.clipboard.writeText(path);
    showToast("Copied the path.");
  } catch {
    showToast("Couldn't copy the path.", "error");
  }
}

/** Makes the next chat start in a folder, then goes to the homepage. */
export function startChatIn(folder: string) {
  pendingCwd.value = folder;
  openHome();
  showToast(`The next chat starts in ${tildePath(folder)}.`);
}

export { fileUrl };

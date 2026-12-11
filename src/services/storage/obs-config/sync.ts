import { lstat, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { debug, log } from "@/utils/logger";
import { mapLimit } from "@/utils/concurrency";
import { S3_SYNC_CONCURRENCY } from "@/utils/constants";
import { deleteKeys, downloadToFile, uploadFile } from "@/services/storage/s3-objects";
import { MediaError } from "@/services/storage/media-error";
import { openFile, openRoot, openSubdir, walkTree, type TreeFile } from "@/services/storage/media-paths";
import { hashFile, type ManifestEntry } from "./manifest";
import type { SyncBudget } from "./quota";
import { pathExists } from "./paths";

// Generic engine that mirrors a local dir to an S3 prefix (and back), driven
// by the sync manifest. push.ts / pull.ts decide which dirs and prefixes.

// S3 rejects keys over 1024 bytes.
const MAX_KEY_BYTES = 1024;

// ── Local walk ──────────────────────────────────────────────────────────────

// SECURITY: both synced dirs are bind mounts the OBS container (uid 1000) can
// write, and this runs as root on every autosave. So files are listed and read
// by dir handle (media-paths.ts), never by name: a dir the container swaps for
// a symlink to another instance's tree is refused, not followed (SWIRL-462).
// Dirs deeper than MAX_DEPTH (media-paths.ts) are not walked, so not synced;
// OBS config never nests that deep.
export type LocalFile = TreeFile;

// Returns null when the dir doesn't exist, so a push after removeLocalConfig
// can't read "no files" as "user deleted everything". Any other read error
// throws for the same reason, instead of returning a partial listing.
async function walkFiles(base: string): Promise<LocalFile[] | null> {
  // walkTree's openRoot would create a missing base.
  if (!(await pathExists(base))) return null;
  return walkTree(base);
}

// Reopens a scanned file by handle from the base, one component at a time,
// since the tree may have changed since the scan. `rel` holds raw names from
// readdir (no "/", NUL, "." or ".."), so they are used as-is: openParent's
// lexicalClean would rewrite "\\" to "/" and refuse control chars. null when
// it is gone or no longer a regular file under the base (e.g. a parent swapped
// for a symlink). Caller closes it.
async function openScanned(base: string, rel: string): Promise<FileHandle | null> {
  const parts = rel.split("/");
  const name = parts.pop()!;
  let dir: FileHandle | null = await openRoot(base);
  try {
    for (const part of parts) {
      const prev: FileHandle = dir;
      try {
        dir = await openSubdir(prev, part).catch((e) => {
          if (e instanceof MediaError) return null; // symlink or not a dir
          throw e;
        });
      } finally {
        await prev.close().catch(() => {});
      }
      if (!dir) return null;
    }
    return (await openFile(dir, name))?.file ?? null;
  } finally {
    await dir?.close().catch(() => {});
  }
}

// ── Upload (dir -> prefix) ──────────────────────────────────────────────────

export interface SyncStats {
  uploaded: number;
  deleted: number;
  skipped: number;
  bytes: number;
  failed: number;
  // New or grown files left local because they'd pass the storage budget.
  overQuota: number;
  overQuotaBytes: number;
}

export interface SyncSectionOptions {
  localBase: string;
  prefix: string;
  entries: Record<string, ManifestEntry>;
  filter: (rel: string) => boolean;
  hashContent: boolean;
  deletes: boolean;
  // Config dir: the plugin_config subtree caps apply (see quota.ts).
  capped: boolean;
}

// The section's files that the policy syncs; null when the dir doesn't exist.
export async function scanSection(opts: SyncSectionOptions): Promise<LocalFile[] | null> {
  const files = await walkFiles(opts.localBase);
  if (files === null) return null;
  return files.filter((f) => {
    if (!opts.filter(f.rel)) return false;
    // S3 rejects keys over 1024 bytes. Such a file would fail every push and
    // keep the instance on its leftover dir forever, so skip it instead.
    if (Buffer.byteLength(`${opts.prefix}${f.rel}`) > MAX_KEY_BYTES) {
      log("warn", "skipping file with a path too long for S3", { prefix: opts.prefix, path: f.rel.slice(0, 200) });
      return false;
    }
    return true;
  });
}

// Charges what S3 already holds for this section, before any section uploads,
// so new config can't take the room existing media already uses. Tracked files
// this push is about to delete don't count; template entries aren't in the
// user's prefix. A file that shrank counts at its new size already, so in
// either section one file's growth isn't refused before another's shrink.
export function chargeTracked(budget: SyncBudget, opts: SyncSectionOptions, wanted: LocalFile[] | null): void {
  const local = new Map(wanted?.map((f) => [f.rel, f.size]));
  for (const [rel, entry] of Object.entries(opts.entries)) {
    const size = local.get(rel);
    if (entry.source === "template" || (wanted && opts.deletes && size === undefined)) continue;
    budget.keep(rel, chargedSize(entry, size), opts.capped);
  }
}

function chargedSize(entry: ManifestEntry, localSize: number | undefined): number {
  return Math.min(entry.size, localSize ?? entry.size);
}

// Mirrors one local dir to one S3 prefix, touching only what changed since the
// manifest was last written. Entries are only updated for operations that
// succeeded, so failures are retried by the next push. A file over the budget
// keeps its old entry and S3 copy, if any.
export async function syncSection(opts: SyncSectionOptions, wanted: LocalFile[] | null, budget: SyncBudget): Promise<SyncStats> {
  const stats: SyncStats = { uploaded: 0, deleted: 0, skipped: 0, bytes: 0, failed: 0, overQuota: 0, overQuotaBytes: 0 };
  if (wanted === null) return stats;
  const { entries } = opts;

  // Budget picked sequentially in path order, so what fits doesn't depend on
  // upload timing. shortcut: a re-saved template file with unchanged content
  // is charged before the hash shows it needs no upload; template files are
  // KBs, refund it if that ever flags someone.
  const changed: LocalFile[] = [];
  // Scanned but gone (or no longer a regular file) by upload time: a deleting
  // push removes its S3 copy instead of keeping it as still present.
  const vanished = new Set<string>();
  for (const f of [...wanted].sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
    const prev = entries[f.rel];
    if (prev && prev.size === f.size && prev.mtimeMs === f.mtimeMs) {
      stats.skipped++;
      continue;
    }
    const charged = prev?.source === "overlay" ? chargedSize(prev, f.size) : null;
    if (budget.take(f.rel, f.size, charged, opts.capped)) {
      changed.push(f);
    } else {
      stats.overQuota++;
      stats.overQuotaBytes += f.size - (charged ?? 0);
    }
  }

  await mapLimit(changed, S3_SYNC_CONCURRENCY, async (f) => {
    const prev = entries[f.rel];
    let file: FileHandle | null = null;
    try {
      file = await openScanned(opts.localBase, f.rel);
      if (!file) {
        vanished.add(f.rel);
        debug("s3", `skipping ${opts.prefix}${f.rel}: gone or no longer a regular file`);
        return;
      }
      // Reads go through the held fd, never the name.
      const src = `/proc/self/fd/${file.fd}`;
      // OBS rewrites scene JSON on every save even when nothing changed, so a
      // new mtime alone isn't worth an upload -- compare content first.
      const hash = opts.hashContent ? await hashFile(src, f.size) : "";
      if (prev && hash && prev.hash === hash) {
        entries[f.rel] = { ...prev, size: f.size, mtimeMs: f.mtimeMs };
        stats.skipped++;
        return;
      }
      await uploadFile(`${opts.prefix}${f.rel}`, src, f.size);
      entries[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, hash, source: "overlay" };
      stats.uploaded++;
      stats.bytes += f.size;
    } catch (e) {
      stats.failed++;
      debug("s3", `upload failed for ${opts.prefix}${f.rel}: ${(e as Error).message}`);
    } finally {
      await file?.close().catch(() => {});
    }
  });

  if (!opts.deletes) return stats;

  // Anything tracked that's no longer present (or no longer passes the policy)
  // is removed from S3, so deleted scene collections don't come back.
  const present = new Set(wanted.map((f) => f.rel).filter((rel) => !vanished.has(rel)));
  const gone = Object.keys(entries).filter((rel) => !present.has(rel));
  const goneKeys: string[] = [];
  for (const rel of gone) {
    if (entries[rel]?.source === "template") delete entries[rel];
    else goneKeys.push(`${opts.prefix}${rel}`);
  }
  if (goneKeys.length > 0) {
    try {
      const deleted = await deleteKeys(goneKeys);
      for (const key of deleted) delete entries[key.slice(opts.prefix.length)];
      stats.deleted += deleted.length;
      stats.failed += goneKeys.length - deleted.length;
    } catch (e) {
      stats.failed += goneKeys.length;
      debug("s3", `batch delete failed under ${opts.prefix}: ${(e as Error).message}`);
    }
  }

  return stats;
}

// ── Download (prefix -> dir) ────────────────────────────────────────────────

interface DownloadRecord {
  entries: Record<string, ManifestEntry>;
  source: ManifestEntry["source"];
  hashContent: boolean;
  filter: (rel: string) => boolean;
}

export async function downloadPrefix(keys: string[], prefix: string, localBase: string, record: DownloadRecord): Promise<void> {
  const baseResolved = resolve(localBase) + sep;

  await mapLimit(keys, S3_SYNC_CONCURRENCY, async (key) => {
    const rel = key.slice(prefix.length);
    if (!rel || rel.includes("\0")) return;
    const localPath = resolve(localBase, rel);
    if (!localPath.startsWith(baseResolved)) {
      log("warn", "skipping S3 key with path traversal", { key });
      return;
    }
    if (!(await downloadToFile(key, localPath))) return;
    if (!record.filter(rel)) return;
    const st = await lstat(localPath);
    record.entries[rel] = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      hash: record.hashContent ? await hashFile(localPath) : "",
      source: record.source,
    };
  });
}

// Keys under a user's prefix that the sync policy no longer keeps (logs,
// browser caches, legacy plugins/ and profile copies, the ws password file)
// are deleted while we have the listing anyway, so every instance's prefix
// cleans itself up on its next start.
export async function pruneKeys(keys: string[], instanceId: string, what: string): Promise<void> {
  if (keys.length === 0) return;
  try {
    const deleted = await deleteKeys(keys);
    log("info", `pruned unsynced ${what} keys from S3`, { instanceId, deleted: deleted.length, total: keys.length });
  } catch (e) {
    log("warn", `failed to prune unsynced ${what} keys from S3`, { instanceId, error: (e as Error).message });
  }
}

export function splitByPolicy<T extends { key: string }>(objects: T[], prefix: string, filter: (rel: string) => boolean) {
  const keep: T[] = [];
  const junk: string[] = [];
  for (const o of objects) {
    if (filter(o.key.slice(prefix.length))) keep.push(o);
    else junk.push(o.key);
  }
  return { keep, junk };
}

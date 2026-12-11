import {
  OBS_BROWSER_STORAGE_MAX_BYTES,
  OBS_MEDIA_QUOTA_MB_FALLBACK,
  OBS_PLUGIN_CONFIG_MAX_BYTES,
  OBS_SYNC_MAX_FILES,
} from "@/utils/constants";
import type { ManifestEntry } from "./manifest";

// ── Per-instance storage budget ─────────────────────────────────────────────
// The container writes media/ and obs-studio/ itself, past the files API's
// quota check, so every push and pull runs against one budget of
// storage_quota_mb for config and media together. What S3 already holds is
// counted first; new or grown files then get room in path order, config before
// media, and whatever doesn't fit stays local (push) or in S3 (pull).
// Template files are ours, not the user's, and never count.

export function quotaBytes(quotaMb: number | null | undefined): number {
  // Rows from before the storage columns have no quota (see routes/files.ts).
  return (quotaMb ?? OBS_MEDIA_QUOTA_MB_FALLBACK) * 1024 * 1024;
}

const PLUGIN_CONFIG = "plugin_config/";

function subtreeOf(rel: string): { key: string; max: number } | null {
  if (!rel.startsWith(PLUGIN_CONFIG)) return null;
  const end = rel.indexOf("/", PLUGIN_CONFIG.length);
  if (end < 0) return null;
  const key = rel.slice(0, end + 1);
  return { key, max: key === `${PLUGIN_CONFIG}obs-browser/` ? OBS_BROWSER_STORAGE_MAX_BYTES : OBS_PLUGIN_CONFIG_MAX_BYTES };
}

export class SyncBudget {
  bytes = 0;
  files = 0;
  overFiles = 0;
  overBytes = 0;
  private subtrees = new Map<string, number>();

  constructor(readonly maxBytes: number) {}

  // `capped`: the path is in the config dir, where the plugin_config subtree
  // caps apply (a media file may share the name without being one).
  private addSubtree(rel: string, delta: number, capped: boolean): void {
    const sub = capped ? subtreeOf(rel) : null;
    if (sub) this.subtrees.set(sub.key, (this.subtrees.get(sub.key) ?? 0) + delta);
  }

  // Already in S3: counted, never refused.
  keep(rel: string, size: number, capped: boolean): void {
    this.bytes += size;
    this.files++;
    this.addSubtree(rel, size, capped);
  }

  // Reserves room for a file whose S3 copy (if any) is `prevSize` bytes and
  // was already counted by keep(). False, recorded as over quota, if it would
  // pass the quota, the file-count cap or its subtree cap. Shrinking or
  // same-size rewrites always fit.
  take(rel: string, size: number, prevSize: number | null, capped: boolean): boolean {
    const delta = size - (prevSize ?? 0);
    const sub = capped ? subtreeOf(rel) : null;
    const tooBig =
      delta > 0 &&
      (this.bytes + delta > this.maxBytes || (sub !== null && (this.subtrees.get(sub.key) ?? 0) + delta > sub.max));
    const tooMany = prevSize === null && this.files + 1 > OBS_SYNC_MAX_FILES;
    if (tooBig || tooMany) {
      this.overFiles++;
      this.overBytes += delta;
      return false;
    }
    this.bytes += delta;
    if (prevSize === null) this.files++;
    this.addSubtree(rel, delta, capped);
    return true;
  }

  // Keys that fit, in listing order, for a pull. The rest are not restored
  // but tracked as in S3 and not local (mtimeMs -1 never matches a file), so
  // push counts them and the next deleting push removes them: S3 settles back
  // within the quota. A path the template layer already holds keeps its
  // template entry instead, so the template copy isn't pushed over the user's.
  fit(
    objects: { key: string; size: number }[],
    prefix: string,
    capped: boolean,
    entries: Record<string, ManifestEntry>,
  ): string[] {
    const keys: string[] = [];
    for (const o of objects) {
      const rel = o.key.slice(prefix.length);
      if (this.take(rel, o.size, null, capped)) keys.push(o.key);
      else entries[rel] ??= { size: o.size, mtimeMs: -1, hash: "", source: "overlay" };
    }
    return keys;
  }

  get exceeded(): boolean {
    return this.overFiles > 0 || this.bytes > this.maxBytes;
  }
}

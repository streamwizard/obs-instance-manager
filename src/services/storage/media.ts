// User media file-manager for a running instance's /home/app/media mount.
//
// All operations are scoped to localMediaDir(instanceId) -- the same host dir
// that clients/docker.ts bind-mounts to /home/app/media and that obs-config/ syncs
// to S3. Each mutation syncs just its own key. This service only ever touches files
// while the instance is running (the caller guards on status); on stop the
// existing lifecycle pushes to S3 and removes the local dir.
//
// Every mutation (for uploads: the commit, not the body read) runs under
// withInstanceLock so an upload/rename/delete can never interleave with a
// stop's final push + removeLocalConfig, which would otherwise write into (or
// read from) a half-deleted tree.
import { lstat, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import {
  deleteObsMediaFile,
  localConfigDir,
  localMediaDir,
  moveObsMediaFile,
  pushObsMediaFile,
  s3OnlyBytes,
} from "@/services/storage/obs-config";
import { isSyncedConfigPath } from "@/services/storage/obs-sync-policy";
import type { MediaSource } from "@/services/storage/obs-config/media-sync";
import { getInstanceByIdAdmin, updateInstance } from "@/clients/streamwizard-api/instances";
import { withInstanceLock } from "@/utils/instance-lock";
import { OBS_MEDIA_MAX_FILE_BYTES } from "@/utils/constants";
import {
  contentMatchesExtension,
  extensionOf,
  isAllowedExtension,
  MEDIA_SNIFF_BYTES,
} from "@/utils/media-types";
import { debug, log } from "@/utils/logger";
import { MediaError } from "@/services/storage/media-error";
import { MAX_DEPTH, at, lexicalClean, handleStream, openFile, openParent, openRoot, openSubdir, testHooks } from "@/services/storage/media-paths";
import { registerUpload, unregisterUpload } from "@/services/storage/upload-cancel";

// OBS runs as uid/gid 1000 inside the container (obs-cloud-container Dockerfile).
// The manager process runs as root, so files it writes land root-owned; chown
// them so OBS can read them in the file picker. Best-effort: if the manager
// isn't root, world-readable default perms still let OBS read.
const OBS_UID = 1000;
const OBS_GID = 1000;

export interface MediaFile {
  path: string; // relative to the media root, forward-slashed
  size: number;
  modified: string; // ISO
}

export interface MediaListing {
  files: MediaFile[];
  used_bytes: number;
  quota_bytes: number;
}


// Recursively walks the media dir by handle (see media-paths.ts), returning
// real files only: symlinks are skipped and a dir swapped for one is refused.
// Only "not there / not a dir" is skipped; other errors (EMFILE...) propagate
// so a failed walk never under-reports used bytes. Dirs deeper than MAX_DEPTH
// (container-made; uploads never nest that deep) are not walked.
async function walk(dir: FileHandle, prefix: string, out: MediaFile[], depth = 0): Promise<void> {
  for (const entry of await readdir(at(dir, ""), { withFileTypes: true })) {
    const rel = prefix + entry.name;
    if (entry.isDirectory()) {
      if (depth >= MAX_DEPTH) continue;
      const sub = await openSubdir(dir, entry.name).catch((e) => {
        if (e instanceof MediaError) return null; // symlink or not a dir
        throw e;
      });
      if (!sub) continue;
      try {
        await testHooks.afterOpenDir?.(rel);
        await walk(sub, `${rel}/`, out, depth + 1);
      } finally {
        await sub.close();
      }
    } else if (entry.isFile()) {
      const st = await lstat(at(dir, entry.name)).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (st?.isFile()) out.push({ path: rel, size: st.size, modified: st.mtime.toISOString() });
    }
  }
}

async function listFiles(base: string): Promise<MediaFile[]> {
  const files: MediaFile[] = [];
  const root = await openRoot(base);
  try {
    await walk(root, "", files);
  } finally {
    await root.close();
  }
  return files;
}

// The quota covers the synced OBS config too (obs-config/quota.ts), which the
// container writes outside this API, and keys a pull left in S3 over quota:
// the same "what the instance holds" the sync writes to used_storage_bytes.
async function nonMediaBytes(instanceId: string): Promise<number> {
  // openRoot mkdirs; a stopped instance must not get a config dir (pull reads it as a leftover).
  const dir = localConfigDir(instanceId);
  const files = (await lstat(dir).catch(() => null))?.isDirectory() ? await listFiles(dir) : [];
  const config = files.filter((f) => isSyncedConfigPath(f.path)).reduce((sum, f) => sum + f.size, 0);
  return config + (await s3OnlyBytes(instanceId));
}

function quotaBytes(instance: { storage_quota_mb: number }): number {
  return instance.storage_quota_mb * 1024 * 1024;
}

// Persists the freshly-computed usage back to the DB (best-effort) so the
// dashboard's storage bar is correct without the panel re-summing anything.
async function syncUsage(instanceId: string, usedBytes: number): Promise<void> {
  await updateInstance(instanceId, { used_storage_bytes: usedBytes }).catch((e) =>
    log("warn", "failed to persist used_storage_bytes", { instanceId, error: (e as Error).message }),
  );
}

export async function getListing(instance: {
  id: string;
  storage_quota_mb: number;
}): Promise<MediaListing> {
  const base = localMediaDir(instance.id);
  const files = await listFiles(base);
  const used = files.reduce((sum, f) => sum + f.size, 0) + (await nonMediaBytes(instance.id));
  await syncUsage(instance.id, used);
  return { files, used_bytes: used, quota_bytes: quotaBytes(instance) };
}

// Only uploadFile's own temp name; `.tmp` is not an allowed extension, so an
// owner can't name a real file like this to slip it past the quota.
const UPLOAD_TMP = /^\.upload-[0-9a-f-]{36}\.tmp$/;

// Bytes of committed files, leaving out the upload's own target and temp files.
function committedBytes(files: MediaFile[], targetRel: string): number {
  return files
    .filter((f) => f.path !== targetRel && !UPLOAD_TMP.test(basename(f.path)))
    .reduce((sum, f) => sum + f.size, 0);
}

// Streams an upload to disk under the media root, enforcing the per-file
// ceiling and the instance quota as bytes arrive (so an oversized or
// quota-busting upload is aborted mid-stream, not after buffering it all).
//
// The body is read WITHOUT the instance lock: the owner controls how long it
// stays open, and holding the lock would keep the instance out of the plan
// sweep and stall stopInstance (SWIRL-452). Only the commit (quota re-check,
// rename, S3 push) runs under the lock; a stop aborts the read via abortUploads.
export async function uploadFile(
  instance: { id: string; user_id: string; storage_quota_mb: number; container_id: string | null },
  relPath: string,
  body: ReadableStream<Uint8Array>,
  declaredSize: number | null,
): Promise<MediaListing> {
  // Fast reject on extension before touching the stream. Content is verified
  // against the extension's magic bytes once the head arrives (below).
  const ext = extensionOf(relPath);
  if (!isAllowedExtension(ext)) {
    throw new MediaError("Unsupported file type", 400);
  }

  // One upload per instance, so temp files can't multiply disk use past the quota.
  const ctl = registerUpload(instance.id);
  if (!ctl) throw new MediaError("Another upload is in progress", 409);
  const stopping = () => new MediaError("Instance is stopping", 409);
  try {
    const base = localMediaDir(instance.id);
    // Lexical check first, so a bad path never creates any dirs.
    const rel = lexicalClean(relPath);

    const usedExcludingTarget = committedBytes(await listFiles(base), rel) + (await nonMediaBytes(instance.id));
    const quota = quotaBytes(instance);

    if (declaredSize !== null) {
      if (declaredSize > OBS_MEDIA_MAX_FILE_BYTES) {
        throw new MediaError("File exceeds the maximum allowed size", 413);
      }
      if (usedExcludingTarget + declaredSize > quota) {
        throw new MediaError("Upload would exceed the storage quota", 413);
      }
    }
    if (ctl.signal.aborted) throw stopping();

    // Write to a random temp file (O_EXCL: never follows or reuses a planted
    // name) in the verified parent, then rename it into place. rename()
    // replaces whatever is at the target (including a symlink the container
    // may have raced onto it) rather than following it.
    const target = await openParent(base, rel, true);
    // null only if the container removed a dir between our mkdir and open.
    if (!target) throw new MediaError("Folder changed during upload, try again", 409);
    const tmp = at(target.dir, `.upload-${crypto.randomUUID()}.tmp`);
    let handle: FileHandle | null = null;
    let written = 0;
    let sniffed = false;
    const headChunks: Uint8Array[] = [];
    let headLen = 0;

    // Verifies the buffered leading bytes match the claimed extension, once we
    // have enough of them. Throws before the file is committed so a disguised
    // non-media blob never gets renamed into place or pushed to S3.
    const verifyHead = () => {
      const size = Math.min(headLen, MEDIA_SNIFF_BYTES);
      const head = new Uint8Array(size);
      let off = 0;
      for (const c of headChunks) {
        if (off >= size) break;
        const take = c.subarray(0, size - off);
        head.set(take, off);
        off += take.byteLength;
      }
      if (!contentMatchesExtension(ext, head)) {
        throw new MediaError("File contents do not match its extension", 400);
      }
      sniffed = true;
    };

    try {
      handle = await open(tmp, "wx");
      const reader = body.getReader();
      // Cancelling settles a read that is stalled on a trickling body.
      ctl.signal.addEventListener("abort", () => reader.cancel().catch(() => {}), { once: true });
      while (true) {
        const { done, value } = await reader.read();
        if (ctl.signal.aborted) throw stopping();
        if (done) break;
        written += value.byteLength;
        if (written > OBS_MEDIA_MAX_FILE_BYTES) {
          throw new MediaError("File exceeds the maximum allowed size", 413);
        }
        if (usedExcludingTarget + written > quota) {
          throw new MediaError("Upload would exceed the storage quota", 413);
        }
        if (!sniffed) {
          headChunks.push(value);
          headLen += value.byteLength;
          if (headLen >= MEDIA_SNIFF_BYTES) verifyHead();
        }
        // write() may be partial; loop so no bytes are silently dropped.
        for (let off = 0; off < value.byteLength; ) {
          off += (await handle.write(value, off)).bytesWritten;
        }
      }
      // Stream ended before MEDIA_SNIFF_BYTES (a tiny file) -- verify what we got.
      if (!sniffed) verifyHead();
      // chown through the descriptor, never by name.
      await handle.chown(OBS_UID, OBS_GID).catch((e) =>
        debug("media", `chown failed for ${rel}: ${(e as Error).message}`),
      );
      await handle.close();

      return await withInstanceLock(instance.id, async () => {
        if (ctl.signal.aborted) throw stopping();
        // An upload that started after a stop's abortUploads must not land in a
        // stopped (or since restarted) instance.
        const fresh = await getInstanceByIdAdmin(instance.id);
        if (fresh?.status !== "running" || fresh.container_id !== instance.container_id) throw stopping();
        // Another upload may have committed while this one streamed.
        if (committedBytes(await listFiles(base), rel) + (await nonMediaBytes(instance.id)) + written > quota) {
          throw new MediaError("Upload would exceed the storage quota", 413);
        }
        await rename(tmp, at(target.dir, target.name));
        await syncOpened(instance.id, target.dir, target.name, "media push to S3 failed after upload", (src) =>
          pushObsMediaFile(instance.user_id, instance.id, rel, src),
        );

        log("info", "media file uploaded", { instanceId: instance.id, path: rel, bytes: written });
        return getListing(instance);
      });
    } catch (err) {
      await handle?.close().catch(() => {});
      await unlink(tmp).catch(() => {});
      throw err;
    } finally {
      await target.dir.close();
    }
  } finally {
    unregisterUpload(instance.id, ctl);
  }
}

// Renames a file within the media root. Returns scene_reference_warning: true
// because OBS scene collections store absolute /home/app/media/... paths -- a
// rename silently breaks any source pointing at the old name. We warn rather
// than rewrite scene JSON (fragile, and OBS may be holding the file open).
export async function renameFile(
  instance: { id: string; user_id: string },
  fromPath: string,
  toPath: string,
): Promise<{ scene_reference_warning: boolean }> {
  return withInstanceLock(instance.id, async () => {
    // Keep the media dir to allowlisted extensions -- a rename must not turn a
    // stored asset into e.g. a .exe/.html sitting in our S3.
    if (!isAllowedExtension(extensionOf(toPath))) {
      throw new MediaError("Unsupported file type", 400);
    }

    const base = localMediaDir(instance.id);
    const toRel = lexicalClean(toPath);
    const from = await openParent(base, fromPath);
    if (!from) throw new MediaError("File not found", 404);
    let to: Awaited<ReturnType<typeof openParent>> = null;
    try {
      const src = await lstat(at(from.dir, from.name)).catch(() => null);
      if (!src || !src.isFile()) throw new MediaError("File not found", 404);

      to = await openParent(base, toRel, true);
      // lstat (not stat) so a symlink squatting on the target name is treated
      // as "exists" and rejected rather than followed.
      if (await lstat(at(to!.dir, to!.name)).then(() => true).catch(() => false)) {
        throw new MediaError("A file with that name already exists", 409);
      }
      await rename(at(from.dir, from.name), at(to!.dir, to!.name));
      // Move the S3 key too, so a restart's pull doesn't resurrect the
      // pre-rename file.
      await syncOpened(instance.id, to!.dir, to!.name, "S3 media move failed after rename", (src) =>
        moveObsMediaFile(instance.user_id, instance.id, from.rel, toRel, src),
      );
    } finally {
      await from.dir.close();
      await to?.dir.close();
    }

    log("info", "media file renamed", { instanceId: instance.id, from: fromPath, to: toPath });
    return { scene_reference_warning: true };
  });
}

export async function deleteFile(
  instance: { id: string; user_id: string; storage_quota_mb: number },
  relPath: string,
): Promise<MediaListing> {
  return withInstanceLock(instance.id, async () => {
    const target = await openParent(localMediaDir(instance.id), relPath);
    if (!target) throw new MediaError("File not found", 404);
    const { rel } = target;
    try {
      const st = await lstat(at(target.dir, target.name)).catch(() => null);
      if (!st || !st.isFile()) throw new MediaError("File not found", 404);
      // unlink under the verified parent handle: never follows a symlink, even
      // one raced onto the name after the lstat (it would remove the link).
      await unlink(at(target.dir, target.name));
    } finally {
      await target.dir.close();
    }

    // Delete the S3 key now rather than waiting for the next full push, so a
    // crash before then can't restore the file on the next start.
    await deleteObsMediaFile(instance.user_id, instance.id, rel).catch((e) =>
      log("warn", "S3 media key delete failed after delete", { instanceId: instance.id, error: (e as Error).message }),
    );

    log("info", "media file deleted", { instanceId: instance.id, path: relPath });
    return getListing(instance);
  });
}

// Hands the S3 sync the file reopened through the verified dir handle, so it
// never re-reads it by name (SWIRL-449). Best-effort, as before.
async function syncOpened(
  instanceId: string,
  dir: FileHandle,
  name: string,
  failMsg: string,
  sync: (src: MediaSource) => Promise<void>,
): Promise<void> {
  const opened = await openFile(dir, name).catch(() => null);
  try {
    if (!opened) throw new Error("not a regular file");
    await sync({ path: `/proc/self/fd/${opened.file.fd}`, st: opened.st });
  } catch (e) {
    log("warn", failMsg, { instanceId, error: (e as Error).message });
  } finally {
    await opened?.file.close();
  }
}

// Opens a single media file for download/streaming back to the browser.
// Throws MediaError(404) if it isn't a real file. The stream reads from the
// opened descriptor (see handleStream).
export async function resolveDownload(
  instanceId: string,
  relPath: string,
): Promise<{ stream: ReadableStream<Uint8Array>; name: string; size: number }> {
  const target = await openParent(localMediaDir(instanceId), relPath);
  if (!target) throw new MediaError("File not found", 404);
  try {
    const opened = await openFile(target.dir, target.name);
    if (!opened) throw new MediaError("File not found", 404);
    return { stream: handleStream(opened.file), name: target.name, size: opened.st.size };
  } finally {
    await target.dir.close();
  }
}

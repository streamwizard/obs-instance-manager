import { constants as C, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { MediaError } from "@/services/storage/media-error";

// SECURITY: the media dir is a bind mount the OBS container writes to, so the
// (semi-trusted) container can plant symlinks inside it and swap a directory
// for a symlink at any moment. The manager runs as root, so anything that
// re-resolves a path by name after checking it (TOCTOU) can be redirected to
// another instance's dir or the host. So nothing is resolved by name:
//   1. Lexically reject absolute paths, "..", ".", empty segments, control chars.
//   2. Open realpath(base) as a directory handle -- the mount root itself is
//      root-owned and not container-replaceable.
//   3. Walk each component from the parent's handle with O_DIRECTORY|O_NOFOLLOW
//      via /proc/self/fd/<fd>/<name> (openat emulation: Bun has no openat), so
//      a symlink anywhere is refused, never followed.
//   4. The final op (open/lstat/rename/unlink/mkdir) names exactly one
//      component under a held, verified parent handle (see `at`).
// A held dir handle cannot leave this instance's media tree: the container can
// rename dirs only within its bind mount (cross-mount rename is EXDEV), so a
// swap after the check moves the dir we hold, not where our next op lands.
const DIR_FLAGS = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;

// Max dir levels in a media path. The listing walks no deeper, so the API
// refuses deeper paths: a file it cannot count would bypass the quota.
export const MAX_DEPTH = 32;

export function lexicalClean(relPath: string): string {
  // Reject control chars (incl. NUL, CR, LF) up front: they have no place in a
  // filename and would otherwise ride through to headers (Content-Disposition)
  // as a CRLF-injection vector, or confuse the filesystem.
  if (!relPath || /[\x00-\x1f\x7f]/.test(relPath)) {
    throw new MediaError("Invalid file path", 400);
  }
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..") || parts.length > MAX_DEPTH + 1) {
    throw new MediaError("Invalid file path", 400);
  }
  return cleaned;
}

// Path of one entry directly under a held dir handle. Only the last component
// is looked up by name; the dir itself is the handle's inode.
export function at(dir: FileHandle, name: string): string {
  return `/proc/self/fd/${dir.fd}/${name}`;
}

// Test seam: runs after each directory handle is opened, so a test can swap the
// dir for a symlink in the window between check and use.
export const testHooks: { afterOpenDir?: (rel: string) => void | Promise<void> } = {};

export async function openRoot(base: string): Promise<FileHandle> {
  await mkdir(base, { recursive: true });
  return open(await realpath(base), DIR_FLAGS);
}

// Opens `name` under `dir` as a directory, refusing symlinks. Returns null if it
// does not exist (and `create` is false).
export async function openSubdir(dir: FileHandle, name: string, create = false): Promise<FileHandle | null> {
  if (create) await mkdir(at(dir, name)).catch((e) => { if (e.code !== "EEXIST") throw e; });
  try {
    return await open(at(dir, name), DIR_FLAGS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "ENOTDIR") {
      const st = await lstat(at(dir, name)).catch(() => null);
      throw new MediaError(st?.isSymbolicLink() ? "Symlinked paths are not allowed" : "Invalid file path", 400);
    }
    throw e;
  }
}

export interface MediaTarget {
  dir: FileHandle; // verified parent directory of the target; caller closes
  name: string; // final component
  rel: string; // cleaned path relative to the media root
}

// Validates relPath and walks its parent dirs by handle. Returns null when a
// parent is missing and `create` is false. With `create`, missing dirs are made
// one component at a time under the verified parent.
export async function openParent(base: string, relPath: string, create = false): Promise<MediaTarget | null> {
  const rel = lexicalClean(relPath);
  const parts = rel.split("/");
  const name = parts.pop()!;
  let dir = await openRoot(base);
  try {
    for (let i = 0; i < parts.length; i++) {
      const prev = dir;
      try {
        dir = (await openSubdir(prev, parts[i]!, create)) as FileHandle;
      } finally {
        await prev.close().catch(() => {});
      }
      if (!dir) return null;
      await testHooks.afterOpenDir?.(parts.slice(0, i + 1).join("/"));
    }
    // The final name must not be a symlink either (matches the old behaviour).
    if ((await lstat(at(dir, name)).catch(() => null))?.isSymbolicLink()) {
      throw new MediaError("Symlinked paths are not allowed", 400);
    }
    return { dir, name, rel };
  } catch (e) {
    await dir?.close().catch(() => {});
    throw e;
  }
}

export interface TreeFile {
  rel: string; // "/"-separated, relative to the walked base
  size: number;
  mtimeMs: number;
}

// Recursively walks `base` by handle, returning real files only: symlinks are
// skipped and a dir swapped for one is refused. Only "not there / not a dir" is
// skipped; other errors (EMFILE...) propagate so a failed walk never
// under-reports. Dirs deeper than MAX_DEPTH (container-made; uploads never nest
// that deep) are not walked. Used by the media listing and the S3 sync.
export async function walkTree(base: string): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const root = await openRoot(base);
  try {
    await walk(root, "", out, 0);
  } finally {
    await root.close();
  }
  return out;
}

async function walk(dir: FileHandle, prefix: string, out: TreeFile[], depth: number): Promise<void> {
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
      if (st?.isFile()) out.push({ rel, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
}

const O_PATH = 0o10000000; // Linux; node:fs does not export it

// Opens a regular file under a verified dir for reading, or null if it is not
// one. O_PATH first, so no FIFO/device open handler runs as root; then reopen
// that exact inode through its fd. Caller closes `file`.
export async function openFile(dir: FileHandle, name: string): Promise<{ file: FileHandle; st: Stats } | null> {
  const p = await open(at(dir, name), O_PATH | C.O_NOFOLLOW).catch(() => null);
  if (!p) return null;
  try {
    if (!(await p.stat()).isFile()) return null;
    const file = await open(`/proc/self/fd/${p.fd}`, C.O_RDONLY | C.O_NOCTTY);
    try {
      return { file, st: await file.stat() };
    } catch (e) {
      await file.close().catch(() => {});
      throw e;
    }
  } finally {
    await p.close();
  }
}

// Streams from the descriptor; closes it on EOF, read error and client cancel.
export function handleStream(handle: FileHandle): ReadableStream<Uint8Array> {
  const close = () => handle.close().catch(() => {});
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const buf = new Uint8Array(64 * 1024);
        const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
        if (bytesRead === 0) {
          await close();
          controller.close();
        } else {
          controller.enqueue(buf.subarray(0, bytesRead));
        }
      } catch (err) {
        await close();
        controller.error(err);
      }
    },
    cancel: close,
  });
}

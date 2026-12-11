// SWIRL-449: the OBS container can swap a verified media dir for a symlink
// between the manager's check and its file op. These tests do that swap from
// the walk's test hook and assert nothing in another instance's dir is read,
// moved, deleted, listed or pushed to S3. SWIRL-450's descriptor tests (final
// name swapped after the open, cancel closes the fd, chown via the handle) and
// SWIRL-452's commit re-read are at the end.
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = await mkdtemp(join(tmpdir(), "media-test-"));
const mediaDir = (id: string) => join(ROOT, id, "media");

process.env.OBS_CONFIG_BASE = ROOT; // manifest lives here too

// Fake S3: records the bytes each upload read. copyObject fails so a rename
// takes the upload fallback, which reads the local file.
const s3 = new Map<string, Uint8Array>();
mock.module("@/services/storage/s3-objects", () => ({
  uploadFile: async (key: string, path: string) => void s3.set(key, await Bun.file(path).bytes()),
  copyObject: async () => {
    throw new Error("no copy in test");
  },
  deleteKeys: async (keys: string[]) => keys,
}));
const sync = await import("@/services/storage/obs-config/media-sync");
mock.module("@/services/storage/obs-config", () => ({
  localMediaDir: mediaDir,
  localConfigDir: (id: string) => join(ROOT, id, "config"),
  s3OnlyBytes: async () => 0,
  ...sync,
}));
const s3Text = (rel: string) => new TextDecoder().decode(s3.get(`obs-media/u/a/${rel}`));
mock.module("@/clients/streamwizard-api/instances", () => ({
  updateInstance: async () => {},
  // SWIRL-452: the upload commit re-reads the row.
  getInstanceByIdAdmin: async () => ({ status: "running", container_id: "c1" }),
}));

const { deleteFile, getListing, renameFile, resolveDownload, uploadFile } = await import("@/services/storage/media");
const { lexicalClean, openFile, openRoot, testHooks } = await import("@/services/storage/media-paths");

const A = { id: "a", user_id: "u", storage_quota_mb: 10, container_id: "c1" };
const B_FILE = "B-SECRET";
// 1x1 PNG header is enough for the magic-byte sniff.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2]);

async function snapshotB(): Promise<string[]> {
  const out: string[] = [];
  for (const f of (await readdir(join(mediaDir("b"), "sub"))).sort()) {
    out.push(`${f}=${await readFile(join(mediaDir("b"), "sub", f), "utf8")}`);
  }
  return out;
}

// After the walk has opened A's "sub" (skipping the first `skip` opens), replace
// it with a symlink to B's "sub".
function swapOnOpen(dir = "sub", skip = 0) {
  testHooks.afterOpenDir = async (rel) => {
    if (rel !== dir || skip-- > 0) return;
    testHooks.afterOpenDir = undefined;
    await rename(join(mediaDir("a"), dir), join(mediaDir("a"), `${dir}-moved`));
    await symlink(join(mediaDir("b"), "sub"), join(mediaDir("a"), dir));
  };
}

beforeEach(async () => {
  testHooks.afterOpenDir = undefined;
  s3.clear();
  await rm(ROOT, { recursive: true, force: true });
  for (const id of ["a", "b"]) await mkdir(join(mediaDir(id), "sub"), { recursive: true });
  await writeFile(join(mediaDir("a"), "sub", "f.png"), "A-FILE");
  await writeFile(join(mediaDir("b"), "sub", "f.png"), B_FILE);
  await writeFile(join(mediaDir("b"), "sub", "other.png"), B_FILE);
});

afterAll(() => rm(ROOT, { recursive: true, force: true }));

const before = ["f.png=B-SECRET", "other.png=B-SECRET"];

describe("dir swapped for a symlink after the check", () => {
  test("download reads A's file, never B's", async () => {
    swapOnOpen();
    const { stream } = await resolveDownload("a", "sub/f.png");
    expect(await new Response(stream).text()).toBe("A-FILE");
    expect(await snapshotB()).toEqual(before);
  });

  test("delete removes nothing in B", async () => {
    swapOnOpen();
    await deleteFile(A, "sub/f.png");
    expect(await snapshotB()).toEqual(before);
    expect(await readdir(join(mediaDir("a"), "sub-moved"))).toEqual([]);
  });

  test("rename moves nothing out of B", async () => {
    swapOnOpen();
    await renameFile(A, "sub/f.png", "moved.png");
    expect(await snapshotB()).toEqual(before);
    expect(await readFile(join(mediaDir("a"), "moved.png"), "utf8")).toBe("A-FILE");
    expect(s3Text("moved.png")).toBe("A-FILE");
  });

  test("rename into the swapped dir does not land in B", async () => {
    swapOnOpen();
    await writeFile(join(mediaDir("a"), "top.png"), "A-TOP");
    await renameFile(A, "top.png", "sub/new.png");
    expect(await snapshotB()).toEqual(before);
    expect(await readFile(join(mediaDir("a"), "sub-moved", "new.png"), "utf8")).toBe("A-TOP");
    // The S3 sync reads the file it renamed, not whatever "sub/new.png" now names.
    expect(s3Text("sub/new.png")).toBe("A-TOP");
  });

  test("upload does not write into B", async () => {
    swapOnOpen("sub", 1); // the first open is the quota listing
    await uploadFile(A, "sub/f.png", new Response(PNG).body!, PNG.byteLength);
    expect(await snapshotB()).toEqual(before);
    // The write landed in the dir the walk held (A's, now renamed).
    expect(new Uint8Array(await readFile(join(mediaDir("a"), "sub-moved", "f.png")))).toEqual(PNG);
    // S3 got A's upload, not B's file now behind the "sub/f.png" name.
    expect(s3.get("obs-media/u/a/sub/f.png")).toEqual(PNG);
  });

  test("listing does not list B's files", async () => {
    swapOnOpen();
    const { files } = await getListing(A);
    expect(files.map((f) => f.path)).toEqual(["sub/f.png"]);
  });
});

describe("symlinks at rest", () => {
  test("intermediate symlink is rejected", async () => {
    await symlink(join(mediaDir("b"), "sub"), join(mediaDir("a"), "link"));
    await expect(resolveDownload("a", "link/f.png")).rejects.toMatchObject({ status: 400 });
    await expect(deleteFile(A, "link/f.png")).rejects.toMatchObject({ status: 400 });
    await expect(renameFile(A, "link/f.png", "x.png")).rejects.toMatchObject({ status: 400 });
    await expect(uploadFile(A, "link/n.png", new Response(PNG).body!, null)).rejects.toMatchObject({ status: 400 });
    expect((await getListing(A)).files.map((f) => f.path)).toEqual(["sub/f.png"]);
    expect(await snapshotB()).toEqual(before);
  });

  test("final symlink is rejected", async () => {
    await symlink(join(mediaDir("b"), "sub", "f.png"), join(mediaDir("a"), "l.png"));
    await expect(resolveDownload("a", "l.png")).rejects.toMatchObject({ status: 400 });
    await expect(deleteFile(A, "l.png")).rejects.toMatchObject({ status: 400 });
    await expect(renameFile(A, "l.png", "x.png")).rejects.toMatchObject({ status: 400 });
    await expect(renameFile(A, "sub/f.png", "l.png")).rejects.toMatchObject({ status: 400 });
    await expect(uploadFile(A, "l.png", new Response(PNG).body!, null)).rejects.toMatchObject({ status: 400 });
    expect(await snapshotB()).toEqual(before);
  });

  test("a file used as a directory is rejected", async () => {
    await expect(resolveDownload("a", "sub/f.png/x.png")).rejects.toMatchObject({ status: 400 });
  });
});

describe("normal use still works", () => {
  test("upload, list, download, rename, delete", async () => {
    await uploadFile(A, "new/deep/n.png", new Response(PNG).body!, PNG.byteLength);
    expect((await getListing(A)).files.map((f) => f.path).sort()).toEqual(["new/deep/n.png", "sub/f.png"]);
    const dl = await resolveDownload("a", "new/deep/n.png");
    expect(dl.size).toBe(PNG.byteLength);
    expect(new Uint8Array(await new Response(dl.stream).arrayBuffer())).toEqual(PNG);
    await renameFile(A, "new/deep/n.png", "moved/n.png");
    await expect(renameFile(A, "sub/f.png", "moved/n.png")).rejects.toMatchObject({ status: 409 });
    await deleteFile(A, "moved/n.png");
    expect((await getListing(A)).files.map((f) => f.path)).toEqual(["sub/f.png"]);
    await expect(resolveDownload("a", "missing/x.png")).rejects.toMatchObject({ status: 404 });
    // No upload temp files left behind.
    expect((await readdir(join(mediaDir("a"), "new", "deep"))).length).toBe(0);
  });
});

describe("download and listing edge cases", () => {
  test("a FIFO is refused without blocking", async () => {
    await Bun.$`mkfifo ${join(mediaDir("a"), "p.png")}`;
    await expect(resolveDownload("a", "p.png")).rejects.toMatchObject({ status: 404 });
  });

  test("listing stops at the depth cap", async () => {
    const deep = join(mediaDir("a"), ...Array(40).fill("d"));
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "x.png"), "x");
    expect((await getListing(A)).files.map((f) => f.path)).toEqual(["sub/f.png"]);
  });

  test("the API refuses paths deeper than the listing counts", () => {
    expect(() => lexicalClean([...Array(33).fill("d"), "x.png"].join("/"))).toThrow("Invalid file path");
    expect(lexicalClean([...Array(32).fill("d"), "x.png"].join("/"))).toContain("x.png");
  });
});

describe("descriptor binding (SWIRL-450)", () => {
  const OUTSIDE = join(ROOT, "outside-secret.txt");
  beforeEach(() => writeFile(OUTSIDE, B_FILE));

  test("the open itself refuses a symlink (O_NOFOLLOW), not just the lstat check", async () => {
    await symlink(OUTSIDE, join(mediaDir("a"), "l.png"));
    const root = await openRoot(mediaDir("a"));
    try {
      expect(await openFile(root, "l.png")).toBeNull();
    } finally {
      await root.close();
    }
  });

  test("a directory with a media name is 404", async () => {
    await mkdir(join(mediaDir("a"), "dir.png"));
    await expect(resolveDownload("a", "dir.png")).rejects.toMatchObject({ status: 404 });
  });

  test("bytes come from the checked descriptor even if the name is swapped after", async () => {
    const name = join(mediaDir("a"), "sub", "f.png");
    const { stream, size, name: base } = await resolveDownload("a", "sub/f.png");
    expect(size).toBe("A-FILE".length);
    expect(base).toBe("f.png");
    await rename(name, join(mediaDir("a"), "sub", "moved.png"));
    await symlink(OUTSIDE, name);
    expect(await new Response(stream).text()).toBe("A-FILE");
  });

  test("cancelling the stream closes the descriptor", async () => {
    await writeFile(join(mediaDir("a"), "d.png"), new Uint8Array(256 * 1024));
    const probe = await open(join(mediaDir("a"), "d.png"));
    const close = spyOn(Object.getPrototypeOf(probe), "close");
    await probe.close();
    const { stream } = await resolveDownload("a", "d.png");
    close.mockClear(); // the walk's own dir handles are closed by now
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
  });

  test("a symlink raced onto the final name is replaced, its target untouched, chown via the handle", async () => {
    const final = join(mediaDir("a"), "e.png");
    const probe = await open(OUTSIDE);
    const chown = spyOn(Object.getPrototypeOf(probe), "chown");
    await probe.close();

    // Plant the symlink after the walk has checked the name, mid-stream.
    let planted = false;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          if (!planted) {
            await symlink(OUTSIDE, final);
            planted = true;
            c.enqueue(PNG);
          } else {
            c.close();
          }
        },
      },
      { highWaterMark: 0 }, // no eager pull: plant only once uploadFile reads
    );
    await uploadFile(A, "e.png", body, null);

    expect(planted).toBe(true);
    expect((await lstat(final)).isFile()).toBe(true);
    expect(new Uint8Array(await readFile(final))).toEqual(PNG);
    expect(await readFile(OUTSIDE, "utf8")).toBe(B_FILE);
    expect(chown).toHaveBeenCalledTimes(1);
    expect(chown).toHaveBeenCalledWith(1000, 1000);
    chown.mockRestore();
  });

  test("media.ts never chowns by name", async () => {
    const src = await readFile(join(import.meta.dir, "media.ts"), "utf8");
    expect(src).not.toMatch(/(^|[^.])\bchown\(/m);
  });
});

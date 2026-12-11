// SWIRL-449: the OBS container can swap a verified media dir for a symlink
// between the manager's check and its file op. These tests do that swap from
// the walk's test hook and assert nothing in another instance's dir is read,
// moved, deleted, listed or pushed to S3.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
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
mock.module("@/services/storage/obs-config", () => ({ localMediaDir: mediaDir, ...sync }));
const s3Text = (rel: string) => new TextDecoder().decode(s3.get(`obs-media/u/a/${rel}`));
mock.module("@/clients/streamwizard-api/instances", () => ({ updateInstance: async () => {} }));

const { deleteFile, getListing, renameFile, resolveDownload, uploadFile } = await import("@/services/storage/media");
const { lexicalClean, testHooks } = await import("@/services/storage/media-paths");

const A = { id: "a", user_id: "u", storage_quota_mb: 10 };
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
    const { body } = await resolveDownload("a", "sub/f.png");
    expect(await new Response(body).text()).toBe("A-FILE");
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
    expect(new Uint8Array(await new Response(dl.body).arrayBuffer())).toEqual(PNG);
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

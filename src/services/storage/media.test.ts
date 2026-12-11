// SWIRL-450: download and upload bind check and use to one descriptor, so the
// OBS container (which can write the media bind mount) can't swap the final
// name for a symlink to a host file between the check and the use.
import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CONFIG_BASE = await mkdtemp(join(tmpdir(), "media-test-"));
const OUTSIDE = await mkdtemp(join(tmpdir(), "media-outside-"));
process.env.OBS_CONFIG_BASE = CONFIG_BASE;

mock.module("@/clients/streamwizard-api/instances", () => ({ updateInstance: async () => ({}) }));
mock.module("@/services/storage/obs-config", () => ({
  localMediaDir: (id: string) => join(CONFIG_BASE, id, "media"),
  pushObsMediaFile: async () => {},
  moveObsMediaFile: async () => {},
  deleteObsMediaFile: async () => {},
}));

const { openRegularNoFollow, resolveDownload, uploadFile } = await import("@/services/storage/media");

afterAll(async () => {
  await rm(CONFIG_BASE, { recursive: true, force: true });
  await rm(OUTSIDE, { recursive: true, force: true });
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(24).fill(7)]);
const SECRET = "host secret, must never leave";

async function setup(id: string) {
  const media = join(CONFIG_BASE, id, "media");
  await mkdir(media, { recursive: true });
  const outside = join(OUTSIDE, `${id}-secret.txt`);
  await writeFile(outside, SECRET);
  return { media, outside };
}

describe("download", () => {
  test("a symlink at the final name never yields the outside bytes", async () => {
    const { media, outside } = await setup("dl-link");
    await symlink(outside, join(media, "a.png"));
    await expect(resolveDownload("dl-link", "a.png")).rejects.toMatchObject({ status: expect.any(Number) });
  });

  test("the open itself refuses a symlink (O_NOFOLLOW) with 404", async () => {
    const { media, outside } = await setup("dl-nofollow");
    const link = join(media, "b.png");
    await symlink(outside, link);
    await expect(openRegularNoFollow(link)).rejects.toMatchObject({ status: 404 });
  });

  test("a non-regular file is 404", async () => {
    const { media } = await setup("dl-dir");
    await mkdir(join(media, "dir.png"));
    await expect(openRegularNoFollow(join(media, "dir.png"))).rejects.toMatchObject({ status: 404 });
  });

  test("bytes come from the checked descriptor even if the name is swapped after", async () => {
    const { media, outside } = await setup("dl-swap");
    const name = join(media, "c.png");
    await writeFile(name, "original bytes");
    const { stream, size, name: base } = await resolveDownload("dl-swap", "c.png");
    expect(size).toBe("original bytes".length);
    expect(base).toBe("c.png");
    // The container swaps the name for a symlink to a host file.
    await rename(name, join(media, "moved.png"));
    await symlink(outside, name);
    expect(await new Response(stream).text()).toBe("original bytes");
  });

  test("cancelling the stream closes the descriptor", async () => {
    const { media } = await setup("dl-cancel");
    await writeFile(join(media, "d.png"), new Uint8Array(256 * 1024));
    const probe = await open(join(media, "d.png"));
    const close = spyOn(Object.getPrototypeOf(probe), "close");
    await probe.close();
    close.mockClear();
    const { stream } = await resolveDownload("dl-cancel", "d.png");
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
  });
});

describe("upload", () => {
  test("a symlink raced onto the final name is replaced, its target untouched, chown via the handle", async () => {
    const { media, outside } = await setup("up-race");
    const final = join(media, "e.png");
    const probe = await open(outside);
    const proto = Object.getPrototypeOf(probe);
    await probe.close();
    const chown = spyOn(proto, "chown");

    // Plant the symlink after resolveSafe has checked the name, mid-stream.
    let planted = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (!planted) {
          await symlink(outside, final);
          planted = true;
          c.enqueue(PNG);
        } else {
          c.close();
        }
      },
    }, { highWaterMark: 0 }); // no eager pull: plant only once uploadFile reads

    await uploadFile({ id: "up-race", user_id: "u", storage_quota_mb: 10 }, "e.png", body, null);

    expect(planted).toBe(true);
    expect((await lstat(final)).isFile()).toBe(true);
    expect(new Uint8Array(await readFile(final))).toEqual(PNG);
    expect(await readFile(outside, "utf8")).toBe(SECRET);
    expect((await lstat(outside)).isFile()).toBe(true);
    expect(chown).toHaveBeenCalledTimes(1);
    expect(chown).toHaveBeenCalledWith(1000, 1000);
    chown.mockRestore();
  });

  test("media.ts no longer chowns by name", async () => {
    const src = await readFile(join(import.meta.dir, "media.ts"), "utf8");
    expect(src).not.toMatch(/(^|[^.])\bchown\(/m);
  });
});

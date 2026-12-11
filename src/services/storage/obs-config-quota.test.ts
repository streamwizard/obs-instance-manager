import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// SWIRL-451: the container writes media/ and obs-studio/ itself, so the S3
// sync must hold storage_quota_mb (and the subtree / file-count caps) too.

const CONFIG_BASE = await mkdtemp(join(tmpdir(), "obs-quota-test-"));
process.env.OBS_CONFIG_BASE = CONFIG_BASE;

const bucket = new Map<string, Uint8Array>();
const puts: string[] = [];
const deleted: string[] = [];
let onPut: ((key: string) => Promise<void>) | null = null;

const send = async (cmd: { constructor: { name: string }; input: any }) => {
  const input = cmd.input;
  switch (cmd.constructor.name) {
    case "ListObjectsV2Command": {
      const Contents = [...bucket.keys()]
        .filter((k) => k.startsWith(input.Prefix))
        .sort()
        .map((Key) => ({ Key, ETag: `"${Key}"`, Size: bucket.get(Key)!.byteLength }));
      return { Contents, IsTruncated: false };
    }
    case "GetObjectCommand": {
      const data = bucket.get(input.Key);
      if (!data) throw new Error("NoSuchKey");
      return { Body: { transformToWebStream: () => new Response(data).body } };
    }
    case "PutObjectCommand":
      await onPut?.(input.Key);
      bucket.set(input.Key, new Uint8Array(input.Body));
      puts.push(input.Key);
      return {};
    case "DeleteObjectsCommand":
      for (const { Key } of input.Delete.Objects) {
        bucket.delete(Key);
        deleted.push(Key);
      }
      return { Errors: [] };
  }
  throw new Error(`unexpected command ${cmd.constructor.name}`);
};

const usage: number[] = [];
const warnings: { message: string; meta?: Record<string, unknown> }[] = [];

// Small caps so the tests stay tiny.
const realConstants = await import("@/utils/constants");
mock.module("@/utils/constants", () => ({
  ...realConstants,
  OBS_SYNC_MAX_FILES: 20,
  // One upload at a time, so a test can change a file between two uploads.
  S3_SYNC_CONCURRENCY: 1,
  OBS_BROWSER_STORAGE_MAX_BYTES: 3000,
  OBS_PLUGIN_CONFIG_MAX_BYTES: 2000,
}));
mock.module("@/clients/s3", () => ({ s3ForKey: () => ({ send }), S3_BUCKET: "test-bucket" }));
mock.module("@/clients/streamwizard-api/instances", () => ({
  updateInstance: async (_id: string, fields: { used_storage_bytes: number }) => {
    usage.push(fields.used_storage_bytes);
    return {};
  },
  getInstanceByIdAdmin: async () => ({ status: "running", container_id: "c1" }),
}));
mock.module("@/utils/logger", () => ({
  debug: () => {},
  log: (level: string, message: string, meta?: Record<string, unknown>) => {
    if (level === "warn") warnings.push({ message, meta });
  },
}));

const { pullObsConfig, pushObsConfig, removeLocalConfig } = await import("./obs-config");
const { getListing, uploadFile } = await import("./media");

const USER = "user-1";
const ID = "inst-1";
const OVERLAY = `obs-configs/${USER}/${ID}/`;
const MEDIA = `obs-media/${USER}/${ID}/`;
const TEMPLATE = "obs-templates/default/";
const cfgDir = join(CONFIG_BASE, ID, "obs-studio");
const mediaDir = join(CONFIG_BASE, ID, "media");

// 10_000 bytes, exactly: a power-of-two divisor keeps the float exact.
const QUOTA_BYTES = 10_000;
const QUOTA_MB = QUOTA_BYTES / (1024 * 1024);

const bytes = (n: number) => new Uint8Array(n).fill(120);

async function writeLocal(path: string, size: number) {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, bytes(size));
}

function reset() {
  puts.length = 0;
  deleted.length = 0;
  usage.length = 0;
  warnings.length = 0;
  onPut = null;
}

beforeEach(async () => {
  bucket.clear();
  reset();
  await removeLocalConfig(ID);
});

afterAll(async () => {
  await rm(CONFIG_BASE, { recursive: true, force: true });
});

describe("push quota", () => {
  test("uploads config then media up to the budget, holds the subtree caps, and flags the rest", async () => {
    await writeLocal(join(cfgDir, "basic/scenes/Main.json"), 1000);
    await writeLocal(join(cfgDir, "global.ini"), 100);
    await writeLocal(join(cfgDir, "plugin_config/move-transition/x.json"), 1500);
    await writeLocal(join(cfgDir, "plugin_config/move-transition/y.json"), 1500); // plugin cap 2000
    await writeLocal(join(cfgDir, "plugin_config/obs-browser/IndexedDB/a"), 2000);
    await writeLocal(join(cfgDir, "plugin_config/obs-browser/IndexedDB/b"), 2000); // browser cap 3000
    await writeLocal(join(mediaDir, "a.mp4"), 4000);
    await writeLocal(join(mediaDir, "b.mp4"), 4000); // 8600 + 4000 > quota

    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts.sort()).toEqual([
      `${OVERLAY}basic/scenes/Main.json`,
      `${OVERLAY}global.ini`,
      `${OVERLAY}plugin_config/move-transition/x.json`,
      `${OVERLAY}plugin_config/obs-browser/IndexedDB/a`,
      `${MEDIA}a.mp4`,
    ]);
    // used_storage_bytes is what the instance holds (16100), so above quota = flag.
    expect(usage).toEqual([16_100]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.meta).toMatchObject({ instanceId: ID, usedBytes: 16_100, overQuotaFiles: 3, overQuotaBytes: 7500 });

    // Still over next time, and nothing already in S3 is deleted for it.
    reset();
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts).toEqual([]);
    expect(deleted).toEqual([]);
    expect(usage).toEqual([16_100]);

    // The files API writes the same number.
    await getListing({ id: ID, storage_quota_mb: QUOTA_MB });
    expect(usage).toEqual([16_100, 16_100]);
  });

  test("what S3 already holds counts first: new config can't take existing media's room", async () => {
    await writeLocal(join(mediaDir, "big.mp4"), 9000);
    await pushObsConfig(USER, ID, QUOTA_MB);
    reset();

    await writeLocal(join(cfgDir, "basic/scenes/Main.json"), 2000);
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts).toEqual([]);
    expect(warnings[0]!.meta).toMatchObject({ usedBytes: 11_000, overQuotaFiles: 1, overQuotaBytes: 2000 });
  });

  test("a file grown past the budget keeps its old S3 copy", async () => {
    await writeLocal(join(mediaDir, "a.mp4"), 4000);
    await pushObsConfig(USER, ID, QUOTA_MB);
    reset();

    await writeLocal(join(mediaDir, "a.mp4"), 11_000);
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts).toEqual([]);
    expect(deleted).toEqual([]);
    expect(bucket.get(`${MEDIA}a.mp4`)!.byteLength).toBe(4000);
    expect(usage).toEqual([11_000]);
  });

  test("a file that grows after the scan is uploaded only up to its scanned size", async () => {
    await writeLocal(join(mediaDir, "a.mp4"), 1000);
    await writeLocal(join(mediaDir, "b.mp4"), 1000);
    // a.mp4 goes first; meanwhile the container grows b.mp4 past the quota.
    onPut = async (key) => {
      if (key.endsWith("a.mp4")) await writeLocal(join(mediaDir, "b.mp4"), 50_000);
    };
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(bucket.get(`${MEDIA}b.mp4`)!.byteLength).toBe(1000);
  });

  test("a shrink anywhere makes room for a growth processed before it", async () => {
    await writeLocal(join(cfgDir, "basic/scenes/A.json"), 4000);
    await writeLocal(join(mediaDir, "b.mp4"), 5000);
    await pushObsConfig(USER, ID, QUOTA_MB);
    reset();

    // Config goes first: A grows by 2000 only because b shrinks by 2000.
    await writeLocal(join(cfgDir, "basic/scenes/A.json"), 6000);
    await writeLocal(join(mediaDir, "b.mp4"), 3000);
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts.sort()).toEqual([`${OVERLAY}basic/scenes/A.json`, `${MEDIA}b.mp4`]);
    expect(warnings).toEqual([]);
  });

  test("a config file that grows after the scan is hashed as uploaded, so the next push sends the rest", async () => {
    await writeLocal(join(cfgDir, "basic/scenes/A.json"), 100);
    await writeLocal(join(cfgDir, "basic/scenes/B.json"), 100);
    onPut = async (key) => {
      if (key.endsWith("A.json")) await writeLocal(join(cfgDir, "basic/scenes/B.json"), 2000);
    };
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(bucket.get(`${OVERLAY}basic/scenes/B.json`)!.byteLength).toBe(100);

    onPut = null;
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(bucket.get(`${OVERLAY}basic/scenes/B.json`)!.byteLength).toBe(2000);
  });

  test("the file-count cap holds", async () => {
    for (let i = 0; i < 25; i++) await writeLocal(join(mediaDir, `f${String(i).padStart(2, "0")}.png`), 1);
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts).toHaveLength(20);
    expect(warnings[0]!.meta).toMatchObject({ files: 20, overQuotaFiles: 5 });
  });

  test("within the quota nothing is flagged", async () => {
    await writeLocal(join(mediaDir, "a.mp4"), 4000);
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts).toEqual([`${MEDIA}a.mp4`]);
    expect(warnings).toEqual([]);
    expect(usage).toEqual([4000]);

    // Autosave leaves the column alone; a final push back under quota clears the flag.
    await pushObsConfig(USER, ID, QUOTA_MB, { deletes: false });
    expect(usage).toEqual([4000]);
    await rm(join(mediaDir, "a.mp4"));
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(usage).toEqual([4000, 0]);
  });
});

describe("pull quota", () => {
  test("restores only up to the budget, config first; the template doesn't count", async () => {
    bucket.set(`${TEMPLATE}basic/scenes/Default.json`, bytes(9000));
    bucket.set(`${OVERLAY}basic/scenes/Main.json`, bytes(1000));
    bucket.set(`${OVERLAY}plugin_config/obs-browser/Local Storage/leveldb/000003.log`, bytes(2000));
    bucket.set(`${OVERLAY}plugin_config/obs-browser/Local Storage/leveldb/000004.log`, bytes(2000));
    bucket.set(`${MEDIA}a.mp4`, bytes(4000));
    bucket.set(`${MEDIA}b.mp4`, bytes(4000));

    await pullObsConfig(USER, ID, QUOTA_MB);
    const has = (p: string) => Bun.file(p).exists();
    expect(await has(join(cfgDir, "basic/scenes/Default.json"))).toBe(true);
    expect(await has(join(cfgDir, "basic/scenes/Main.json"))).toBe(true);
    expect(await has(join(cfgDir, "plugin_config/obs-browser/Local Storage/leveldb/000003.log"))).toBe(true);
    expect(await has(join(cfgDir, "plugin_config/obs-browser/Local Storage/leveldb/000004.log"))).toBe(false);
    expect(await has(join(mediaDir, "a.mp4"))).toBe(true);
    expect(await has(join(mediaDir, "b.mp4"))).toBe(false);
    expect(usage).toEqual([13_000]);
    expect(warnings.at(-1)!.meta).toMatchObject({ usedBytes: 13_000, overQuotaFiles: 2, overQuotaBytes: 6000 });
    // Not restored, and kept while OBS runs (autosave doesn't delete)...
    expect(bucket.has(`${MEDIA}b.mp4`)).toBe(true);
    reset();
    await pushObsConfig(USER, ID, QUOTA_MB, { deletes: false });
    expect(puts).toEqual([]);
    expect(deleted).toEqual([]);
    expect(warnings).toEqual([]); // autosave never flags; the final push does

    // ...but the final push removes them, so S3 is back within the quota.
    await pushObsConfig(USER, ID, QUOTA_MB);
    expect(puts).toEqual([]);
    expect(deleted.sort()).toEqual([`${OVERLAY}plugin_config/obs-browser/Local Storage/leveldb/000004.log`, `${MEDIA}b.mp4`]);
    const userTotal = [...bucket.entries()]
      .filter(([k]) => k.startsWith(OVERLAY) || k.startsWith(MEDIA))
      .reduce((sum, [, v]) => sum + v.byteLength, 0);
    expect(userTotal).toBeLessThanOrEqual(QUOTA_BYTES);
  });
});

describe("files API counts synced config", () => {
  test("listing and upload quota include synced config bytes, not unsynced ones", async () => {
    await writeLocal(join(mediaDir, "a.png"), 100);
    await writeLocal(join(cfgDir, "basic/scenes/Main.json"), 9850);
    await writeLocal(join(cfgDir, "logs/2026.txt"), 999);

    const instance = { id: ID, user_id: USER, storage_quota_mb: QUOTA_MB, container_id: "c1" };
    const listing = await getListing(instance);
    expect(listing.used_bytes).toBe(9950);
    expect(usage).toEqual([9950]);

    await expect(uploadFile(instance, "b.png", new Response(bytes(100)).body!, 100)).rejects.toThrow(
      "Upload would exceed the storage quota",
    );
  });
});

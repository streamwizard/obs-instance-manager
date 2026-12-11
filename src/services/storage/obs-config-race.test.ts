// SWIRL-462: config sync runs as root against dirs the OBS container (uid
// 1000) can write. Whatever the container does to the tree while a push runs
// (swap a dir for a symlink to another instance's dir, before, during or after
// the scan), nothing from outside this instance's dir may be listed or uploaded.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CONFIG_BASE = await mkdtemp(join(tmpdir(), "obs-config-race-"));
process.env.OBS_CONFIG_BASE = CONFIG_BASE;

// Fake S3 that records every uploaded body.
const puts: { key: string; body: string }[] = [];
const send = async (cmd: { constructor: { name: string }; input: any }) => {
  if (cmd.constructor.name === "PutObjectCommand") {
    puts.push({ key: cmd.input.Key, body: new TextDecoder().decode(cmd.input.Body) });
    return {};
  }
  if (cmd.constructor.name === "DeleteObjectsCommand") return { Errors: [] };
  throw new Error(`unexpected command ${cmd.constructor.name}`);
};
mock.module("@/clients/s3", () => ({ s3ForKey: () => ({ send }), S3_BUCKET: "test-bucket" }));
mock.module("@/clients/streamwizard-api/instances", () => ({ updateInstance: async () => ({}) }));

const { pushObsConfig } = await import("./obs-config");
const { scanSection, syncSection } = await import("./obs-config/sync");
const { SyncBudget } = await import("./obs-config/quota");
const { isSyncedConfigPath } = await import("./obs-sync-policy");
const { testHooks } = await import("./media-paths");

const SECRET = "B-SECRET";
const cfg = (id: string, rel = "") => join(CONFIG_BASE, id, "obs-studio", rel);
const media = (id: string, rel = "") => join(CONFIG_BASE, id, "media", rel);

async function put(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

// Replaces A's `dir` with a symlink to the same dir in B; `undo` puts it back.
async function swap(aDir: string, bDir: string) {
  await rename(aDir, `${aDir}-real`);
  await symlink(bDir, aDir);
}
async function undo(aDir: string) {
  await unlink(aDir);
  await rename(`${aDir}-real`, aDir);
}

// Nothing B holds may reach S3, by content or by name.
function expectNoLeak() {
  for (const p of puts) {
    expect(p.key.startsWith("obs-configs/u/a/") || p.key.startsWith("obs-media/u/a/")).toBe(true);
    // Exact match: a redirected read is cut to A's size, so a partial secret
    // would still be a leak.
    expect(p.body).toBe("A-FILE");
    expect(p.key).not.toContain("b-only");
  }
}

beforeEach(async () => {
  puts.length = 0;
  testHooks.afterOpenDir = undefined;
  await rm(CONFIG_BASE, { recursive: true, force: true });
  // Same names in both instances, so a read redirected by name would pass
  // every path check and only the content would give it away.
  for (const [id, body] of [["a", "A-FILE"], ["b", SECRET]] as const) {
    await put(cfg(id, "plugin_config/p/same.json"), body);
    await put(cfg(id, "basic/scenes/scene.json"), body);
    await put(media(id, "sub/clip.mp4"), body);
  }
  await put(cfg("b", "plugin_config/p/b-only.json"), SECRET);
  await put(media("b", "sub/b-only.mp4"), SECRET);
});

afterAll(() => rm(CONFIG_BASE, { recursive: true, force: true }));

const configOpts = () => ({
  localBase: cfg("a"),
  prefix: "obs-configs/u/a/",
  entries: {},
  filter: isSyncedConfigPath,
  hashContent: true,
  deletes: false,
  capped: true,
});

describe("config sync vs a container rewriting the tree", () => {
  // Tests 2 and 3 fail on the old by-name sync; test 1 pins the walk's
  // behaviour when the swap lands mid-scan.
  test("a dir swapped for a symlink during the scan is neither listed through nor read", async () => {
    let swapped = false;
    testHooks.afterOpenDir = async (rel) => {
      if (rel !== "plugin_config/p") return;
      testHooks.afterOpenDir = undefined;
      await swap(cfg("a", "plugin_config/p"), cfg("b", "plugin_config/p"));
      swapped = true;
    };
    const files = await scanSection(configOpts());
    expect(swapped).toBe(true);
    // The walk holds the dir it opened, so it lists A's files, never B's.
    expect(files!.map((f) => f.rel).sort()).toEqual(["basic/scenes/scene.json", "plugin_config/p/same.json"]);

    await syncSection(configOpts(), files, new SyncBudget(1e9));
    expectNoLeak();
    // A's own file outside the swapped dir still syncs.
    expect(puts.map((p) => p.key)).toContain("obs-configs/u/a/basic/scenes/scene.json");
  });

  test("a dir swapped for a symlink between scan and upload is not read through", async () => {
    const files = await scanSection(configOpts());
    await swap(cfg("a", "plugin_config/p"), cfg("b", "plugin_config/p"));
    await swap(cfg("a", "basic"), cfg("b", "basic"));

    await syncSection(configOpts(), files, new SyncBudget(1e9));
    expectNoLeak();
    expect(puts).toEqual([]);
  });

  test("raw names are reopened as-is, and a file gone before upload is deleted from S3", async () => {
    await put(cfg("a", "plugin_config/p/x\\y.json"), "A-FILE");
    const opts = { ...configOpts(), deletes: true, entries: { "plugin_config/p/gone.json": { size: 1, mtimeMs: 1, hash: "h", source: "overlay" as const } } };
    await put(cfg("a", "plugin_config/p/gone.json"), "A-FILE");
    const files = await scanSection(opts);
    await rm(cfg("a", "plugin_config/p/gone.json"));
    await syncSection(opts, files, new SyncBudget(1e9));
    expectNoLeak();
    expect(puts.map((p) => p.key)).toContain("obs-configs/u/a/plugin_config/p/x\\y.json");
    expect(opts.entries).not.toHaveProperty(["plugin_config/p/gone.json"]);
  });

  test("a full push while the container keeps swapping dirs never leaks", async () => {
    let stop = false;
    let swaps = 0;
    const swapper = (async () => {
      while (!stop) {
        await swap(cfg("a", "plugin_config/p"), cfg("b", "plugin_config/p"));
        await swap(media("a", "sub"), media("b", "sub"));
        // Random hold times, so scans and reads land in both states.
        await Bun.sleep(Math.random() * 3);
        await undo(cfg("a", "plugin_config/p"));
        await undo(media("a", "sub"));
        await Bun.sleep(Math.random() * 3);
        swaps++;
      }
    })();

    for (let i = 0; i < 30; i++) {
      // Without the manifest every push re-reads every file.
      await rm(join(CONFIG_BASE, "a", ".sync-manifest.json"), { force: true });
      await pushObsConfig("u", "a", 100, { deletes: false }).catch(() => {});
    }
    stop = true;
    await swapper;

    expect(swaps).toBeGreaterThan(0);
    expect(puts.length).toBeGreaterThan(0);
    expectNoLeak();
  });
});

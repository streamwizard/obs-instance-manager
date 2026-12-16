import { test, expect, mock, beforeEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The orphan sweep removes only containers and config dirs whose instance row
// is gone (404), skips young and locked ones, and removes nothing when the
// lookup fails.
process.env.S3_ENDPOINT ??= "http://127.0.0.1:1";
process.env.NODE_ID ??= "test-node";
process.env.REST_API_URL ??= "http://127.0.0.1:1";
process.env.NODE_API_KEY ??= "test";

const base = await mkdtemp(join(tmpdir(), "orphan-sweep-"));
const NOW = Date.now();
const OLD = NOW - 2 * 60 * 60 * 1000;

const GONE = "11111111-1111-4111-8111-111111111111";
const LIVE = "22222222-2222-4222-8222-222222222222";
const DOWN = "33333333-3333-4333-8333-333333333333";
const YOUNG = "44444444-4444-4444-8444-444444444444";
const LOCKED = "55555555-5555-4555-8555-555555555555";

let containers: { Id: string; Names: string[]; Created: number }[] = [];
const rows = new Set<string>();
const failing = new Set<string>();
const locked = new Set<string>();
const removed: string[] = [];
const removedDirs: string[] = [];

mock.module("@/clients/docker", () => ({
  docker: { listContainers: async () => containers },
  stopContainer: async () => {},
  removeContainer: async (id: string) => {
    removed.push(id);
  },
  markApiStopping: () => {},
  clearApiStopping: () => {},
}));
mock.module("@/clients/streamwizard-api/instances", () => ({
  getInstanceByIdAdmin: async (id: string) => {
    if (failing.has(id)) throw new Error("rest-api down");
    return rows.has(id) ? { id } : null;
  },
}));
mock.module("@/services/storage/obs-config", () => ({
  removeLocalConfig: async (id: string) => {
    removedDirs.push(id);
  },
}));
mock.module("@/services/storage/obs-config/paths", () => ({ configBaseDir: () => base }));
mock.module("@/utils/instance-lock", () => ({ isInstanceLocked: (id: string) => locked.has(id) }));

const { sweepOrphans, msUntilNextRun } = await import("./orphan-sweep");

function container(id: string, createdMs = OLD) {
  containers.push({ Id: `c-${id}`, Names: [`/obs-instance-${id}`], Created: Math.floor(createdMs / 1000) });
}

async function dir(id: string, mtimeMs = OLD) {
  await mkdir(join(base, id), { recursive: true });
  await utimes(join(base, id), mtimeMs / 1000, mtimeMs / 1000);
}

beforeEach(async () => {
  containers = [];
  rows.clear();
  failing.clear();
  locked.clear();
  removed.length = 0;
  removedDirs.length = 0;
  await rm(base, { recursive: true, force: true });
  await mkdir(base, { recursive: true });
});

afterAll(() => rm(base, { recursive: true, force: true }));

test("removes the container and dir of an instance whose row is gone", async () => {
  container(GONE);
  await dir(GONE);
  container(LIVE);
  await dir(LIVE);
  rows.add(LIVE);

  expect(await sweepOrphans(NOW)).toEqual({ containers: [GONE], dirs: [GONE] });
  expect(removed).toEqual([`c-${GONE}`]);
  expect(removedDirs).toEqual([GONE]);
});

test("keeps everything when the lookup fails", async () => {
  container(DOWN);
  await dir(DOWN);
  failing.add(DOWN);

  expect(await sweepOrphans(NOW)).toEqual({ containers: [], dirs: [] });
});

test("skips young and locked instances, and other containers", async () => {
  container(YOUNG, NOW - 60_000);
  await dir(YOUNG, NOW - 60_000);
  container(LOCKED);
  await dir(LOCKED);
  locked.add(LOCKED);
  containers.push({ Id: "mgr", Names: ["/obs-instance-manager"], Created: OLD / 1000 });
  await mkdir(join(base, "not-an-instance"));

  expect(await sweepOrphans(NOW)).toEqual({ containers: [], dirs: [] });
});

test("next run is the coming 03:00 UTC", () => {
  const at = Date.UTC(2026, 11, 16, 20, 0);
  expect(msUntilNextRun(at)).toBe(7 * 60 * 60 * 1000);
  expect(msUntilNextRun(Date.UTC(2026, 11, 16, 2, 0))).toBe(60 * 60 * 1000);
});

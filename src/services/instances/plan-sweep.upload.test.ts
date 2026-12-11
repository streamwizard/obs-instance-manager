import { test, expect, mock, beforeEach, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// SWIRL-452: an owner's open upload body must not keep an unentitled instance
// out of the plan sweep. Real sweep, stopInstance, media upload and instance
// lock; only Docker, rest-api and S3 are stubbed.
process.env.S3_ENDPOINT ??= "http://127.0.0.1:1";
process.env.NODE_ID ??= "test-node";
process.env.REST_API_URL ??= "http://127.0.0.1:1";
process.env.NODE_API_KEY ??= "test";

const ID = "11111111-2222-4333-8444-555555555555";
const root = mkdtempSync(join(tmpdir(), "swirl-452-"));
const mediaDir = join(root, "media");

type Row = { id: string; user_id: string; status: string; container_id: string | null; storage_quota_mb: number };
let row: Row;
const dockerStops: string[] = [];
let pushes = 0;
let stopGate: Promise<void> | null = null;

mock.module("@/clients/docker", () => ({
  stopContainer: async (id: string) => {
    dockerStops.push(id);
    await stopGate;
  },
  removeContainer: async () => {},
  markApiStopping: () => {},
  clearApiStopping: () => {},
}));
mock.module("@/clients/streamwizard-api/instances", () => ({
  listUnentitledInstanceIds: async () => [ID],
  getInstanceByIdAdmin: async () => ({ ...row }),
  updateInstance: async (_id: string, patch: Partial<Row>) => {
    row = { ...row, ...patch };
    return { ...row };
  },
}));
mock.module("@/clients/streamwizard-api/events", () => ({ broadcastLifecycle: () => {} }));
mock.module("@/clients/streamwizard-api/plugin-token", () => ({ apiRevokePluginToken: async () => {} }));
// persistAndRemoveLocalConfig keeps the dir, so the test sees what the upload left behind.
mock.module("@/services/storage/obs-config", () => ({
  localMediaDir: () => mediaDir,
  localConfigDir: () => `${mediaDir}-no-config`,
  s3OnlyBytes: async () => 0,
  pushObsMediaFile: async () => {
    pushes++;
  },
  moveObsMediaFile: async () => {},
  deleteObsMediaFile: async () => {},
  clearStreamKey: async () => {},
  persistAndRemoveLocalConfig: async () => true,
}));

const { sweepUnentitledInstances } = await import("./plan-sweep");
const { uploadFile } = await import("@/services/storage/media");
const { withInstanceLock } = await import("@/utils/instance-lock");
const { stopInstance } = await import("./stop-instance");

const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(24).fill(0)]);

beforeEach(() => {
  rmSync(mediaDir, { recursive: true, force: true });
  row = { id: ID, user_id: "u1", status: "running", container_id: "c-1", storage_quota_mb: 10 };
  dockerStops.length = 0;
  pushes = 0;
  stopGate = null;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const files = () => (existsSync(mediaDir) ? (readdirSync(mediaDir, { recursive: true }) as string[]) : []);

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(5);
  expect(cond()).toBe(true);
}

test("a revoked plan stops the instance in one sweep despite an open upload", async () => {
  // Sends the PNG head, then never closes: an owner trickling the body.
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(PNG_HEAD);
    },
  });
  const upload = uploadFile(row, "clip.png", body, null);
  upload.catch(() => {});
  await waitFor(() => files().some((f) => f.startsWith(".upload-")));

  expect(await sweepUnentitledInstances()).toEqual([ID]);
  expect(dockerStops).toEqual(["c-1"]);
  expect(row.status).toBe("stopped");

  await expect(upload).rejects.toThrow("Instance is stopping");
  expect(files()).toEqual([]);
});

test("sweep waits on a locked instance and does not stop it again once it is stopped", async () => {
  let release!: () => void;
  // Another stop holds the lock; it finishes by marking the row stopped.
  const otherStop = withInstanceLock(ID, async () => {
    await new Promise<void>((r) => (release = r));
    row = { ...row, status: "stopped", container_id: null };
  });

  const sweep = sweepUnentitledInstances();
  await Bun.sleep(10);
  release();
  await otherStop;

  expect(await sweep).toEqual([]);
  expect(dockerStops).toEqual([]);
});

test("a normal upload still commits", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(PNG_HEAD);
      c.close();
    },
  });
  const listing = await uploadFile(row, "dir/pic.png", body, PNG_HEAD.byteLength);
  expect(listing.files.map((f) => f.path)).toEqual(["dir/pic.png"]);
  expect(listing.used_bytes).toBe(PNG_HEAD.byteLength);
  expect(files().filter((f) => f.includes(".upload-"))).toEqual([]);
});

// Body that sends the PNG head and stays open until close() is called.
function openBody() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c;
      c.enqueue(PNG_HEAD);
    },
  });
  return { body, close: () => ctl.close() };
}

test("a file named like a temp file still counts against the quota", async () => {
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(join(mediaDir, ".upload-1.png"), new Uint8Array(1024 * 1024));
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(PNG_HEAD);
      c.close();
    },
  });
  const small = { ...row, storage_quota_mb: 1 };
  await expect(uploadFile(small, "pic.png", body, PNG_HEAD.byteLength)).rejects.toThrow("storage quota");
});

test("a second upload while one is in flight gets 409; the first still commits", async () => {
  const first = openBody();
  const upload = uploadFile(row, "a.png", first.body, null);
  await waitFor(() => files().some((f) => f.startsWith(".upload-")));

  const second = uploadFile(row, "b.png", openBody().body, null);
  await expect(second).rejects.toMatchObject({ status: 409, message: "Another upload is in progress" });

  first.close();
  expect((await upload).files.map((f) => f.path)).toEqual(["a.png"]);
});

test("an upload that starts after the stop's abort does not commit into the stopped instance", async () => {
  let release!: () => void;
  stopGate = new Promise<void>((r) => (release = r));
  const stop = stopInstance({ ...row } as any);
  await waitFor(() => dockerStops.length === 1);

  const open = openBody();
  const upload = uploadFile({ ...row }, "late.png", open.body, null);
  upload.catch(() => {});
  await waitFor(() => files().some((f) => f.startsWith(".upload-")));

  release();
  await stop;
  expect(row.status).toBe("stopped");

  open.close();
  await expect(upload).rejects.toThrow("Instance is stopping");
  expect(files()).toEqual([]);
  expect(pushes).toBe(0);
});

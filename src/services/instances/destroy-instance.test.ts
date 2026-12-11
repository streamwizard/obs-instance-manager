import { test, expect, mock, beforeEach } from "bun:test";

// Import-time env requirements of the transitive module graph.
process.env.S3_ENDPOINT ??= "http://127.0.0.1:1";
process.env.NODE_ID ??= "test-node";
process.env.REST_API_URL ??= "http://127.0.0.1:1";
process.env.NODE_API_KEY ??= "test";

let byName: { id: string; running: boolean } | null = null;
let deleteError: unknown = null;
const calls = { stop: [] as string[], remove: [] as string[], deleted: [] as string[] };

mock.module("@/clients/docker", () => ({
  findContainerByName: async () => byName,
  stopContainer: async (id: string) => {
    calls.stop.push(id);
  },
  removeContainer: async (id: string) => {
    calls.remove.push(id);
  },
  markApiStopping: () => {},
  clearApiStopping: () => {},
}));
mock.module("@/clients/s3", () => ({ forgetInstanceStorage: () => {} }));
mock.module("@/clients/streamwizard-api/instances", () => ({
  deleteInstance: async (id: string) => {
    if (deleteError) throw deleteError;
    calls.deleted.push(id);
  },
}));
mock.module("@/services/storage/obs-config", () => ({
  removeLocalConfig: async () => {},
  removeS3Config: async () => {},
}));

const { destroyInstance } = await import("./destroy-instance");

const ID = "11111111-2222-4333-8444-555555555555";
const instance = { id: ID, user_id: "u1", container_name: `obs-instance-${ID}` } as any;

beforeEach(() => {
  byName = null;
  deleteError = null;
  calls.stop = [];
  calls.remove = [];
  calls.deleted = [];
});

test("removes the container named after the instance when container_id was cleared", async () => {
  // A `docker restart` outside the manager: the die handler cleared
  // container_id, the start never wrote it back, the container still runs.
  byName = { id: "restarted-container", running: true };

  await destroyInstance({ ...instance, container_id: null });

  expect(calls.stop).toEqual(["restarted-container"]);
  expect(calls.remove).toEqual(["restarted-container"]);
  expect(calls.deleted).toEqual([ID]);
});

test("prefers the container found by name over a stale container_id", async () => {
  // The snapshot is read before the lock (SWIRL-448); the name is current.
  byName = { id: "current", running: true };

  await destroyInstance({ ...instance, container_id: "stale" });

  expect(calls.remove).toEqual(["current"]);
});

test("falls back to container_id when nothing is found by name", async () => {
  await destroyInstance({ ...instance, container_id: "known" });

  expect(calls.remove).toEqual(["known"]);
});

test("still deletes the row when no container exists", async () => {
  await destroyInstance({ ...instance, container_id: null });

  expect(calls.remove).toEqual([]);
  expect(calls.deleted).toEqual([ID]);
});

test("a row that is already gone (404) counts as deleted", async () => {
  deleteError = Object.assign(new Error("not found"), { response: { status: 404 } });

  await destroyInstance({ ...instance, container_id: null });
});

test("other delete failures still throw", async () => {
  deleteError = Object.assign(new Error("boom"), { response: { status: 500 } });

  await expect(destroyInstance({ ...instance, container_id: null })).rejects.toThrow("boom");
});

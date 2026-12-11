import { test, expect, mock, beforeEach } from "bun:test";

// The plan sweep stops exactly what rest-api lists, skips rows that are no
// longer running, and stops nothing when rest-api can't answer (SW-478). A
// locked instance is not skipped (SWIRL-452, see plan-sweep.upload.test.ts).
let unentitled: string[] = [];
let listFails = false;
const rows: Record<string, { id: string; user_id: string; status: string; container_id: string | null }> = {};
const stopped: string[] = [];

mock.module("@/clients/streamwizard-api/instances", () => ({
  listUnentitledInstanceIds: async () => {
    if (listFails) throw new Error("rest-api down");
    return unentitled;
  },
  getInstanceByIdAdmin: async (id: string) => rows[id] ?? null,
}));
mock.module("@/services/instances/stop-instance", () => ({
  stopInstanceIfCurrent: async (instance: { id: string }) => {
    if (instance.id === "i-boom") throw new Error("docker said no");
    stopped.push(instance.id);
    return { stopped: true, row: instance };
  },
}));

const { sweepUnentitledInstances } = await import("./plan-sweep");

function running(id: string) {
  rows[id] = { id, user_id: `owner-${id}`, status: "running", container_id: `c-${id}` };
}

beforeEach(() => {
  unentitled = [];
  listFails = false;
  stopped.length = 0;
  for (const id of Object.keys(rows)) delete rows[id];
});

test("stops every listed running instance", async () => {
  running("i-1");
  running("i-2");
  unentitled = ["i-1", "i-2"];
  expect(await sweepUnentitledInstances()).toEqual(["i-1", "i-2"]);
  expect(stopped).toEqual(["i-1", "i-2"]);
});

test("skips rows that are no longer running", async () => {
  running("i-2");
  rows["i-3"] = { id: "i-3", user_id: "u", status: "stopped", container_id: null };
  unentitled = ["i-2", "i-3", "i-gone"];
  expect(await sweepUnentitledInstances()).toEqual(["i-2"]);
});

test("one failed stop doesn't skip the rest", async () => {
  running("i-boom");
  running("i-2");
  unentitled = ["i-boom", "i-2"];
  expect(await sweepUnentitledInstances()).toEqual(["i-2"]);
});

test("stops nothing when rest-api can't answer", async () => {
  running("i-1");
  listFails = true;
  await expect(sweepUnentitledInstances()).rejects.toThrow("rest-api down");
  expect(stopped).toEqual([]);
});

import { test, expect, mock, beforeEach } from "bun:test";

// Import-time env requirements of the transitive module graph.
process.env.S3_ENDPOINT ??= "http://127.0.0.1:1";
process.env.NODE_ID ??= "test-node";
process.env.REST_API_URL ??= "http://127.0.0.1:1";
process.env.NODE_API_KEY ??= "test";

// SWIRL-448: a DELETE during a create must not leave the container running
// with no row, and a failed create must remove its container even when the
// row is already gone.
let events: string[] = [];
let created: string | null = null;
let rowGone = false;
let createThrows = false;
let insertedId = "";
let holdCreate: Promise<void> | null = null;
let onCreate: () => void = () => {};

mock.module("@/clients/docker", () => ({
  findContainerByName: async () => (created ? { id: created, running: true } : null),
  createContainer: async () => {
    onCreate();
    if (holdCreate) await holdCreate;
    created = "c-1";
    events.push("create");
    if (createThrows) throw new Error("socket hang up");
    return "c-1";
  },
  startContainer: async () => {},
  stopContainer: async () => {},
  removeContainer: async (id: string) => {
    events.push(`remove:${id}`);
  },
  markApiStopping: () => {},
  clearApiStopping: () => {},
}));
mock.module("@/clients/streamwizard-api/instances", () => ({
  countActiveInstances: async () => 0,
  insertInstance: async (row: Record<string, unknown>) => {
    insertedId = row.id as string;
    return row;
  },
  deleteInstance: async () => {
    rowGone = true;
    events.push("delete-row");
  },
  updateInstance: async (id: string, patch: Record<string, unknown>) => {
    if (rowGone) throw new Error("404 instance not found");
    events.push(`update:${patch.status}`);
    return { id, ...patch };
  },
}));
mock.module("@/clients/streamwizard-api/subscriptions", () => ({
  getSubscriptionLimits: async () => ({
    resolution: "1920x1080",
    vram_mb: 4096,
    memory_mb: 4096,
    cpu_quota: 2,
    shm_size: "2g",
    config_template: null,
  }),
}));
mock.module("@/clients/streamwizard-api/events", () => ({ broadcastLifecycle: () => {} }));
mock.module("@/clients/s3", () => ({ forgetInstanceStorage: () => {} }));
mock.module("@/services/cache/node-cache", () => ({
  refreshNode: async () => ({ id: "node-1", max_instances: 10, max_encoder_sessions: null }),
}));
mock.module("@/services/storage/obs-config", () => ({
  pullObsConfig: async () => {},
  injectStreamKey: async () => {},
  injectObsWsPassword: async () => {},
  removeLocalConfig: async () => {},
  removeS3Config: async () => {},
}));
mock.module("@/services/storage/plugins", () => ({ syncPlugins: async () => {} }));
mock.module("@/services/instances/twitch", () => ({ requireStreamKey: async () => "live_key" }));
mock.module("@/services/instances/plugin-token", () => ({ issuePluginTokenOrNull: async () => null }));
mock.module("@/services/cache/instance-secrets-cache", () => ({
  getInstanceSecrets: async () => ({ vnc_password: "vnc" }),
}));

const { createInstance, InstanceProvisionError } = await import("./create-instance");
const { destroyInstance } = await import("./destroy-instance");

const input = { subscriptionId: "sub-1", obsWsPassword: "pw", nodeToken: null };

beforeEach(() => {
  events = [];
  created = null;
  rowGone = false;
  createThrows = false;
  holdCreate = null;
  onCreate = () => {};
});

test("a delete during create waits, then removes the container by name and deletes the row", async () => {
  let release!: () => void;
  holdCreate = new Promise((r) => (release = r));
  let destroying: Promise<void> | undefined;
  // DELETE arrives while create sits in createContainer, with the row as it
  // was read then: container_id still null, no container to find yet.
  onCreate = () => {
    destroying = destroyInstance({
      id: insertedId,
      user_id: "u1",
      container_id: null,
      container_name: `obs-instance-${insertedId}`,
    } as any);
  };

  const creating = createInstance("u1", input);
  await new Promise((r) => setTimeout(r, 10));
  expect(destroying).toBeDefined();
  expect(events).toEqual([]); // destroy is queued behind create's lock

  release();
  await creating;
  await destroying;

  expect(events).toEqual(["create", "update:running", "remove:c-1", "delete-row"]);
});

test("a failed final update removes the container even when the error-status write fails", async () => {
  // The row is deleted between start and the final update (404 on both writes).
  onCreate = () => {
    rowGone = true;
  };

  const err = await createInstance("u1", input).catch((e) => e);

  expect(err).toBeInstanceOf(InstanceProvisionError);
  expect(events).toEqual(["create", "remove:c-1"]);
});

test("a container made by a createContainer call that then failed is removed by name", async () => {
  createThrows = true;

  const err = await createInstance("u1", input).catch((e) => e);

  expect(err).toBeInstanceOf(InstanceProvisionError);
  expect(events).toEqual(["create", "remove:c-1", "update:error"]);
});

import { beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import type { Node } from "@/types";

// SWIRL-419: rest-api drives OBS through POST /obs/instances/:id/command with an
// obs:command node token for one user and one instance, next to the
// auto-switcher's command key.

process.env.S3_ENDPOINT ??= "http://127.0.0.1:1";
process.env.NODE_ID ??= "node-a";
process.env.REST_API_URL ??= "http://127.0.0.1:1";
process.env.NODE_API_KEY ??= "test";

let publicJwk: JWK & { svc?: string };
let privateKey: CryptoKey;
const node = () => ({ id: "node-a", node_token_jwks: { keys: [publicJwk] } }) as Node;
mock.module("@/services/cache/node-cache", () => ({
  getCachedNode: async () => node(),
  refreshNode: async () => node(),
}));

let mockInstance: Record<string, unknown> | null = null;
let lookups = 0;
const unused = () => {
  throw new Error("not stubbed");
};
mock.module("@/clients/streamwizard-api/instances", () => ({
  getInstanceByIdAdmin: async () => {
    lookups++;
    return mockInstance;
  },
  listUserInstances: unused,
  listNodeInstances: unused,
  getInstanceById: unused,
  insertInstance: unused,
  updateInstance: unused,
  updateInstanceByContainerId: unused,
  deleteInstance: unused,
  countActiveInstances: unused,
  listUnentitledInstanceIds: unused,
}));
mock.module("@/clients/streamwizard-api/users", () => ({ isAdmin: unused, canInteractCloudObs: unused, getStreamKey: unused }));
mock.module("@/clients/streamwizard-api/nodes", () => ({ getNode: unused, postReconcileReport: unused }));
mock.module("@/clients/streamwizard-api/subscriptions", () => ({ getSubscriptionLimits: unused }));

const COMMAND_KEY = "good-command-key";
mock.module("@/services/auth/command-key", () => ({
  verifyCommandKey: async (token: string) => token === COMMAND_KEY,
  hasCommandKey: () => true,
  loadCommandKeyHash: async () => {},
  startCommandKeyRefresh: () => {},
}));

// The real obs-command module runs (allowlist included); only the socket is fake.
let obsCalls: string[] = [];
mock.module("obs-websocket-js", () => ({
  default: class {
    async connect() {}
    async call(request: string) {
      obsCalls.push(request);
      return { ok: request };
    }
    async disconnect() {}
  },
}));
mock.module("@/clients/docker", () => ({
  instanceTarget: (name: string, port: number) => `${name}:${port}`,
  OBS_WS_PORT_INTERNAL: 4455,
}));
mock.module("@/services/cache/instance-secrets-cache", () => ({
  getInstanceSecrets: async () => ({ obs_ws_password: "pw", vnc_password: "vnc" }),
}));

const { default: obs } = await import("./obs");
const { resetNodeTokenState } = await import("@/services/auth/node-token");

const app = new Hono();
app.route("/obs", obs);

// iid: "" leaves the claim out.
function sign(
  claims: { scope?: string; iid?: string; sub?: string; role?: string; aud?: string; iatOffset?: number; exp?: number } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const body: Record<string, unknown> = { scope: claims.scope ?? "obs:command", role: claims.role ?? "user" };
  if (claims.iid !== "") body.iid = claims.iid ?? "inst-1";
  return new SignJWT(body)
    .setProtectedHeader({ alg: "EdDSA", kid: publicJwk.kid })
    .setIssuer("streamwizard-node-token")
    .setAudience(claims.aud ?? "node-a")
    .setSubject(claims.sub ?? "user-1")
    .setIssuedAt(now + (claims.iatOffset ?? 0))
    .setExpirationTime(claims.exp ?? now + 60)
    .sign(privateKey);
}

function call(bearer: string, body: unknown = { commands: [{ request: "GetSceneList" }] }) {
  return app.request("/obs/instances/inst-1/command", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  const kp = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = kp.privateKey;
  const jwk = await exportJWK(kp.publicKey);
  publicJwk = { ...jwk, kid: await calculateJwkThumbprint(jwk), alg: "EdDSA", svc: "rest-api" };
});

beforeEach(() => {
  mockInstance = { id: "inst-1", user_id: "user-1", status: "running", container_name: "obs-x" };
  lookups = 0;
  obsCalls = [];
  resetNodeTokenState();
});

test("token for the user's own instance runs the commands", async () => {
  const res = await call(await sign());
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ results: [{ ok: true, response: { ok: "GetSceneList" } }] });
  expect(obsCalls).toEqual(["GetSceneList"]);
});

test("token for another instance: 403 before any lookup", async () => {
  expect((await call(await sign({ iid: "inst-2" }))).status).toBe(403);
  expect(lookups).toBe(0);
  expect(obsCalls).toEqual([]);
});

test("instance owned by someone else: 403, no command runs", async () => {
  mockInstance = { ...mockInstance, user_id: "user-2" };
  expect((await call(await sign())).status).toBe(403);
  expect(obsCalls).toEqual([]);
});

test("token with another scope: 403; an admin role the rest-api key may not sign: 401", async () => {
  expect((await call(await sign({ scope: "instances:control" }))).status).toBe(403);
  expect((await call(await sign({ role: "admin" }))).status).toBe(401);
  expect(obsCalls).toEqual([]);
});

test("token without an instance: 403", async () => {
  expect((await call(await sign({ iid: "" }))).status).toBe(403);
  expect(lookups).toBe(0);
});

test("token for another node: 401", async () => {
  expect((await call(await sign({ aud: "node-b" }))).status).toBe(401);
});

test("token older than a minute with a later exp: 401", async () => {
  const now = Math.floor(Date.now() / 1000);
  expect((await call(await sign({ iatOffset: -90, exp: now + 60 }))).status).toBe(401);
  expect(obsCalls).toEqual([]);
});

test("expired or garbage token: 401", async () => {
  const now = Math.floor(Date.now() / 1000);
  expect((await call(await sign({ exp: now - 30 }))).status).toBe(401);
  const [h, p] = (await sign()).split(".");
  expect((await call(`${h}.${p}.garbage`)).status).toBe(401);
  expect((await call("not-a-jwt")).status).toBe(401);
});

test("command key still works", async () => {
  mockInstance = { ...mockInstance, user_id: "anyone" };
  expect((await call(COMMAND_KEY)).status).toBe(200);
  expect(obsCalls).toEqual(["GetSceneList"]);
});

test("allowlist still applies to token callers", async () => {
  const res = await call(await sign(), { commands: [{ request: "SetProfileParameter" }] });
  expect(res.status).toBe(400);
  expect(obsCalls).toEqual([]);
});

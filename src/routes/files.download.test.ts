// SWIRL-450: the download hands back an open descriptor as a stream. Hono serves
// HEAD from the GET handler and drops the body without cancelling it, so the
// route must cancel the stream itself or the descriptor leaks.
import { expect, mock, test } from "bun:test";
import { Hono } from "hono";

process.env.S3_ENDPOINT ??= "http://127.0.0.1:1";
process.env.NODE_ID ??= "test-node";
process.env.REST_API_URL ??= "http://127.0.0.1:1";
process.env.NODE_API_KEY ??= "test";

mock.module("@/middleware/auth", () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set("userId", "u1");
    await next();
  },
}));
mock.module("@/middleware/scope", () => ({ requireScope: () => async (_c: any, next: any) => next() }));
mock.module("@/clients/streamwizard-api/instances", () => ({
  getInstanceById: async () => ({ id: "i1", status: "running", container_id: "c1", storage_quota_mb: 10 }),
}));

let cancels = 0;
mock.module("@/services/storage/media", () => ({
  getListing: async () => ({}),
  uploadFile: async () => ({}),
  renameFile: async () => ({}),
  deleteFile: async () => ({}),
  resolveDownload: async () => ({
    name: "a.png",
    size: 5,
    stream: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("hello"));
        c.close();
      },
      cancel() {
        cancels++;
      },
    }),
  }),
}));

const { default: files } = await import("./files");
const app = new Hono().route("/instances", files);
const url = "http://x/instances/i1/files/download?path=a.png";

test("HEAD cancels the stream and sends headers only", async () => {
  cancels = 0;
  const res = await app.request(url, { method: "HEAD" });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-length")).toBe("5");
  expect(res.headers.get("content-disposition")).toContain("a.png");
  expect(await res.text()).toBe("");
  expect(cancels).toBe(1);
});

test("GET streams the bytes without cancelling", async () => {
  cancels = 0;
  const res = await app.request(url);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("hello");
  expect(cancels).toBe(0);
});

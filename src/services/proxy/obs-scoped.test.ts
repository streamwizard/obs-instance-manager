import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

// The allowlist lives in obs-command, whose imports want the rest-api env set.
process.env.REST_API_URL ??= "http://127.0.0.1:1";
process.env.NODE_API_KEY ??= "test";
const { scopeClientFrame, scopeHello } = await import("./obs-scoped");

const auth = { challenge: "+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=", salt: "lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=" };
const PASSWORD = "supersecretpassword";

test("Hello with authentication: stripped, challenge remembered", () => {
  const hello = { op: 0, d: { obsWebSocketVersion: "5.5.0", rpcVersion: 1, authentication: auth } };
  const out = scopeHello(JSON.stringify(hello));
  expect(out?.auth).toEqual(auth);
  expect(JSON.parse(out!.frame)).toEqual({ op: 0, d: { obsWebSocketVersion: "5.5.0", rpcVersion: 1 } });
});

test("Hello without authentication: unchanged, no challenge", () => {
  const hello = { op: 0, d: { obsWebSocketVersion: "5.5.0", rpcVersion: 1 } };
  const out = scopeHello(JSON.stringify(hello));
  expect(out?.auth).toBeNull();
  expect(JSON.parse(out!.frame)).toEqual(hello);
});

test("non-Hello upstream frames are not touched", () => {
  expect(scopeHello(JSON.stringify({ op: 7, d: {} }))).toBeNull();
  expect(scopeHello("nope")).toBeNull();
  expect(scopeHello(new ArrayBuffer(2))).toBeNull();
});

test("Identify gets OIM's auth string, client's own is overwritten", () => {
  // Computed independently of the module, step by step per the obs-websocket v5 spec.
  const secret = createHash("sha256").update(PASSWORD + auth.salt).digest().toString("base64");
  const expected = createHash("sha256").update(secret + auth.challenge).digest().toString("base64");
  expect(expected).toBe("1Ct943GAT+6YQUUX47Ia/ncufilbe6+oD6lY+5kaCu4="); // the obs-websocket protocol doc's example

  const identify = { op: 1, d: { rpcVersion: 1, authentication: "client-guess", eventSubscriptions: 4 } };
  const out = scopeClientFrame(JSON.stringify(identify), PASSWORD, auth);
  if (!("forward" in out)) throw new Error("expected forward");
  expect(JSON.parse(out.forward)).toEqual({ op: 1, d: { rpcVersion: 1, authentication: expected, eventSubscriptions: 4 } });
});

test("Identify without a challenge is forwarded unchanged", () => {
  const frame = JSON.stringify({ op: 1, d: { rpcVersion: 1 } });
  expect(scopeClientFrame(frame, PASSWORD, null)).toEqual({ forward: frame });
});

test("allowed request is forwarded unchanged", () => {
  const frame = JSON.stringify({ op: 6, d: { requestType: "SetCurrentProgramScene", requestId: "r1", requestData: { sceneName: "A" } } });
  expect(scopeClientFrame(frame, PASSWORD, auth)).toEqual({ forward: frame, request: "SetCurrentProgramScene" });
  const list = JSON.stringify({ op: 6, d: { requestType: "GetSceneList", requestId: "r2" } });
  expect(scopeClientFrame(list, PASSWORD, auth)).toEqual({ forward: list, request: "GetSceneList" });
});

test("refused request gets the exact op 7 reply", () => {
  const frame = JSON.stringify({ op: 6, d: { requestType: "StopStream", requestId: "r9" } });
  const out = scopeClientFrame(frame, PASSWORD, auth);
  if (!("reply" in out)) throw new Error("expected reply");
  expect(out.reply).toBe(
    '{"op":7,"d":{"requestType":"StopStream","requestId":"r9","requestStatus":{"result":false,"code":204,"comment":"request not allowed"}}}',
  );
});

test("RequestBatch, Reidentify and other ops close with 4403", () => {
  expect(scopeClientFrame(JSON.stringify({ op: 8, d: { requestId: "b", requests: [] } }), PASSWORD, auth)).toEqual({ close: 4403 });
  expect(scopeClientFrame(JSON.stringify({ op: 3, d: {} }), PASSWORD, auth)).toEqual({ close: 4403 });
  expect(scopeClientFrame(JSON.stringify({ op: 5, d: {} }), PASSWORD, auth)).toEqual({ close: 4403 });
});

test("binary frame and invalid JSON close with 4400", () => {
  expect(scopeClientFrame(new ArrayBuffer(4), PASSWORD, auth)).toEqual({ close: 4400 });
  expect(scopeClientFrame(new Uint8Array([1, 2]), PASSWORD, auth)).toEqual({ close: 4400 });
  expect(scopeClientFrame("{not json", PASSWORD, auth)).toEqual({ close: 4400 });
  expect(scopeClientFrame("null", PASSWORD, auth)).toEqual({ close: 4400 });
});

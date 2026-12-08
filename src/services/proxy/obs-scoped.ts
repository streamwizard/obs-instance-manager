import { createHash } from "node:crypto";
import { TOKEN_ALLOWED_REQUESTS } from "@/services/obs/obs-command";

// Frame rules for the scoped obs-websocket proxy (SWIRL-431, /obs/instances/:id/ws).
// The phone app speaks obs-websocket v5 JSON straight to OBS through OIM, but
// OIM logs in for it (the client never sees the OBS password) and only lets
// the requests in TOKEN_ALLOWED_REQUESTS through. Pure functions, no sockets.

export interface ObsAuthChallenge {
  challenge: string;
  salt: string;
}

export type ClientFrameResult =
  | { forward: string; request?: string }
  | { reply: string }
  | { close: number };

const sha256b64 = (s: string) => createHash("sha256").update(s).digest("base64");

/** obs-websocket v5 auth string: base64(sha256(base64(sha256(password + salt)) + challenge)). */
export function obsAuthString(password: string, auth: ObsAuthChallenge): string {
  return sha256b64(sha256b64(password + auth.salt) + auth.challenge);
}

/**
 * Upstream Hello (op 0): strips d.authentication so the client goes straight
 * to an unauthenticated Identify, and returns the challenge for this connection.
 * Returns null when the frame is not a Hello.
 */
export function scopeHello(frame: unknown): { frame: string; auth: ObsAuthChallenge | null } | null {
  if (typeof frame !== "string") return null;
  let msg: { op?: unknown; d?: { authentication?: ObsAuthChallenge } };
  try {
    msg = JSON.parse(frame);
  } catch {
    return null;
  }
  if (msg?.op !== 0 || typeof msg.d !== "object" || msg.d === null) return null;
  const { authentication, ...d } = msg.d;
  return { frame: JSON.stringify({ ...msg, d }), auth: authentication ?? null };
}

/**
 * One client frame. Identify (op 1) gets OIM's auth string, Request (op 6)
 * passes only when allowlisted; anything else closes the client socket.
 */
export function scopeClientFrame(frame: unknown, password: string, auth: ObsAuthChallenge | null): ClientFrameResult {
  if (typeof frame !== "string") return { close: 4400 };
  let msg: { op?: unknown; d?: Record<string, unknown> };
  try {
    msg = JSON.parse(frame);
  } catch {
    return { close: 4400 };
  }
  if (typeof msg !== "object" || msg === null) return { close: 4400 };
  const d = typeof msg.d === "object" && msg.d !== null ? msg.d : {};

  if (msg.op === 1) {
    if (!auth) return { forward: frame };
    return { forward: JSON.stringify({ ...msg, d: { ...d, authentication: obsAuthString(password, auth) } }) };
  }
  if (msg.op === 6) {
    const requestType = d.requestType;
    if (typeof requestType === "string" && TOKEN_ALLOWED_REQUESTS.has(requestType)) {
      return { forward: frame, request: requestType };
    }
    return {
      reply: JSON.stringify({
        op: 7,
        d: {
          requestType,
          requestId: d.requestId,
          requestStatus: { result: false, code: 204, comment: "request not allowed" },
        },
      }),
    };
  }
  return { close: 4403 };
}

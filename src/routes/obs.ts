import { Hono } from "hono";
import { commandAuthMiddleware } from "@/middleware/command-auth";
import { getInstanceByIdAdmin } from "@/clients/streamwizard-api/instances";
import { executeObsCommands, validateObsCommands, ObsCommandError, TOKEN_ALLOWED_REQUESTS } from "@/services/obs/obs-command";
import { log } from "@/utils/logger";
import type { AppVariables } from "@/types";

const obs = new Hono<{ Variables: AppVariables }>();

obs.use("*", commandAuthMiddleware);

// Public, per-node-key-authenticated OBS control for the obs-auto-switcher,
// and for rest-api with a per-user obs:command node token (SWIRL-419).
// Reachable over the node's Cloudflare tunnel, gated by this node's obs_command
// key. The browser path stays on the ticketed blind proxy; this endpoint is the
// one place the node itself speaks obs-websocket, so the OBS password never
// leaves the node.
//
// Body: { commands: [{ request: "SetCurrentProgramScene", params: { sceneUuid } }, ...] }
// 200:  { results: [{ ok, response | error, code? }, ...] }  (per-command outcome;
//       code = obs-websocket request status when OBS refused, e.g. 600 not found)
// 400 invalid/whitelisted-out request (token callers: GetSceneList and
// SetCurrentProgramScene only), 401 bad credential, 403 token not for
// this instance/owner (or wrong scope), 404 unknown instance,
// 409 instance not running, 502 obs-websocket unreachable.
obs.post("/instances/:id/command", async (c) => {
  const instanceId = c.req.param("id");
  // Node-token callers (rest-api, for one user) may only drive the instance
  // the token names, and only if that user owns it (checked after the lookup).
  const token = c.get("nodeToken");
  if (token && token.instanceId !== instanceId) {
    log("warn", "obs command refused: token is for another instance", { instanceId, actor: token.userId });
    return c.json({ error: "Forbidden" }, 403);
  }

  let body: { commands?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  try {
    const commands = validateObsCommands(body.commands, token ? TOKEN_ALLOWED_REQUESTS : undefined);
    const instance = await getInstanceByIdAdmin(instanceId);
    if (!instance) {
      return c.json({ error: "Instance not found" }, 404);
    }
    if (token) {
      if (instance.user_id !== token.userId) {
        log("warn", "obs command refused: instance not the caller's", { instanceId, actor: token.userId });
        return c.json({ error: "Forbidden" }, 403);
      }
      log("info", "obs command", { instanceId, actor: token.userId, requests: commands.map((cmd) => cmd.request) });
    }
    const results = await executeObsCommands(instance, commands);
    return c.json({ results });
  } catch (err) {
    if (err instanceof ObsCommandError) {
      return c.json({ error: err.message }, err.status);
    }
    log("error", "obs command failed", { instanceId, actor: token?.userId ?? "command-key", error: (err as Error).message });
    return c.json({ error: "Internal error" }, 500);
  }
});

export default obs;

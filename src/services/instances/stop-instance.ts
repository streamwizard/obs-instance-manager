import { clearApiStopping, markApiStopping, removeContainer, stopContainer } from "@/clients/docker";
import { getInstanceByIdAdmin, updateInstance } from "@/clients/streamwizard-api/instances";
import { broadcastLifecycle } from "@/clients/streamwizard-api/events";
import { apiRevokePluginToken } from "@/clients/streamwizard-api/plugin-token";
import { clearStreamKey, persistAndRemoveLocalConfig } from "@/services/storage/obs-config";
import { abortUploads } from "@/services/storage/upload-cancel";
import { withInstanceLock } from "@/utils/instance-lock";
import { debug, log } from "@/utils/logger";
import type { Instance } from "@/types";

// Deliberate stop: stops the container, strips the stream key, pushes the
// config to S3, removes the container and marks the row "stopped". Caller
// must have checked instance.container_id is set.
//
// markApiStopping keeps the docker die-event handler (services/docker/event-listener.ts) from
// treating this as an out-of-band exit and doing its own status write/push.
export async function stopInstance(instance: Instance): Promise<Instance> {
  return (await stopInstanceIfCurrent(instance)).row;
}

// Same, but tells whether this call did the stop (false: the row no longer
// carries instance.container_id, e.g. another stop got there first).
export async function stopInstanceIfCurrent(instance: Instance): Promise<{ stopped: boolean; row: Instance }> {
  const id = instance.id;
  // An open upload body must not hold the stop back (SWIRL-452).
  abortUploads(id);

  return withInstanceLock(id, async () => {
    const containerId = instance.container_id as string;
    // A stop queued behind another one (plan sweep vs. a user stop) sees the
    // row as the first stop left it and must not stop it again.
    const fresh = await getInstanceByIdAdmin(id);
    if (fresh?.container_id !== containerId) return { stopped: false, row: fresh ?? instance };
    markApiStopping(containerId);
    // Leading-edge signal: this stop is deliberate. Lets other devices show
    // "Stopping…" instead of reading the imminent socket drop as a blip.
    broadcastLifecycle(id, "stopping");
    try {
      await stopContainer(containerId);

      await clearStreamKey(id).catch((e) =>
        log("warn", "failed to clear stream key before push", { instanceId: id, error: (e as Error).message })
      );

      await persistAndRemoveLocalConfig(instance.user_id, id, instance.storage_quota_mb);

      await removeContainer(containerId).catch((e) =>
        debug("docker", `remove failed for ${id}: ${(e as Error).message}`)
      );

      // The container is gone, so is the token's only holder. A failure only
      // leaves a token nobody has; the next start replaces it.
      await apiRevokePluginToken(id).catch((e: any) =>
        log("warn", "plugin token revoke failed", { instanceId: id, status: e?.response?.status ?? null })
      );

      const row = await updateInstance(id, { container_id: null, status: "stopped" });
      broadcastLifecycle(id, "stopped");
      return { stopped: true, row };
    } finally {
      clearApiStopping(containerId);
    }
  });
}

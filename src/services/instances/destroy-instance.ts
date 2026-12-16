import { clearApiStopping, findContainerByName, markApiStopping, removeContainer, stopContainer } from "@/clients/docker";
import { forgetInstanceStorage } from "@/clients/s3";
import { deleteInstance } from "@/clients/streamwizard-api/instances";
import { removeLocalConfig, removeS3Config } from "@/services/storage/obs-config";
import { withInstanceLock } from "@/utils/instance-lock";
import { debug, log } from "@/utils/logger";
import type { Instance } from "@/types";

/** The S3 wipe failed; the row is kept so the delete can be retried. */
export class InstanceStorageWipeError extends Error {
  constructor() {
    super("Couldn't delete the instance's stored files. Try again in a moment.");
    this.name = "InstanceStorageWipeError";
  }
}

// Permanent delete: tears down the container (if any), wipes the local config
// dir and the S3 prefix, then removes the DB row. Container and local cleanup
// are best-effort so a half-broken instance can still be deleted. The S3 wipe
// is not: rest-api only issues storage credentials while the row exists, so
// removing the row first would leave the files where this node can never
// reach them again (GDPR erasure, Art. 17). The caller retries instead.
export async function destroyInstance(instance: Instance): Promise<void> {
  const id = instance.id;

  await withInstanceLock(id, async () => {
    // container_id is null after an out-of-band `docker restart` (the die
    // handler clears it, nothing writes it back), so look the container up by name.
    const containerId =
      instance.container_id ?? (await findContainerByName(instance.container_name).catch(() => null))?.id;
    if (containerId) {
      markApiStopping(containerId);
      try {
        await stopContainer(containerId).catch((e) =>
          debug("docker", `stop failed for ${id}: ${(e as Error).message}`)
        );

        // No push: the S3 prefix is removed right below.
        await removeLocalConfig(id).catch((e) =>
          log("warn", "failed to remove local config dir before delete", {
            instanceId: id,
            error: (e as Error).message,
          })
        );

        await removeContainer(containerId).catch((e) =>
          debug("docker", `remove failed for ${id}: ${(e as Error).message}`)
        );
      } finally {
        clearApiStopping(containerId);
      }
    }

    try {
      await removeS3Config(instance.user_id, id);
    } catch (e) {
      log("error", "S3 config removal failed, keeping the instance row", { instanceId: id, error: (e as Error).message });
      throw new InstanceStorageWipeError();
    }

    // rest-api tells the owner it was deleted (the row is gone after this).
    await deleteInstance(id);
    forgetInstanceStorage(id);
  });
}

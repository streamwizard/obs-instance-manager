import { debug, log } from "@/utils/logger";
import { updateInstance } from "@/clients/streamwizard-api/instances";
import { isSyncedConfigPath, isSyncedMediaPath } from "@/services/storage/obs-sync-policy";
import { loadManifest, saveManifest } from "./manifest";
import { instanceDir, localConfigDir, localMediaDir, pathExists, s3MediaPrefix, s3Prefix } from "./paths";
import { chargeTracked, scanSection, syncSection, type SyncSectionOptions, type SyncStats } from "./sync";
import { quotaBytes, SyncBudget } from "./quota";
import { removeLocalConfig } from "./cleanup";

// Push retries before a stop gives up and keeps the local dir for next start.
const PUSH_ATTEMPTS = 3;

export interface PushOptions {
  // Mirror local deletions to S3. Autosave turns this off: it runs against a
  // live OBS, which saves scene JSON by renaming files around, so a file can
  // be briefly missing. Final pushes (stop, crash, leftover) run on a stopped
  // container and do delete.
  deletes?: boolean;
}

// Over-quota syncs are flagged, not failed: the warning, and used_storage_bytes
// above the quota on the row. That column is always what the instance holds --
// synced files on disk plus keys only in S3 -- not just what fits; the files
// API's getListing writes the same. Shared with pull.ts.
export async function flagOverQuota(instanceId: string, what: string, budget: SyncBudget): Promise<void> {
  const usedBytes = budget.bytes + budget.overBytes;
  log("warn", `obs ${what} past the storage quota, some files not synced`, {
    instanceId,
    usedBytes,
    quotaBytes: budget.maxBytes,
    overQuotaFiles: budget.overFiles,
    overQuotaBytes: budget.overBytes,
    files: budget.files,
  });
  await persistUsage(instanceId, usedBytes);
}

async function persistUsage(instanceId: string, usedBytes: number): Promise<void> {
  await updateInstance(instanceId, { used_storage_bytes: usedBytes }).catch((e) =>
    log("warn", "failed to persist used_storage_bytes", { instanceId, error: (e as Error).message }),
  );
}

// Uploads the instance's changed OBS config and media to S3 under the user's
// key so it can be restored on any node, within storage_quota_mb for both
// together (see quota.ts). Throws if any file failed, after saving progress,
// so callers can retry.
export async function pushObsConfig(
  userId: string,
  instanceId: string,
  quotaMb: number | null | undefined,
  options: PushOptions = {},
): Promise<void> {
  if (!(await pathExists(instanceDir(instanceId)))) {
    debug("s3", `no local dir to push for instance ${instanceId}`);
    return;
  }

  const deletes = options.deletes ?? true;
  const manifest = await loadManifest(instanceId);
  const configOpts: SyncSectionOptions = {
    localBase: localConfigDir(instanceId),
    prefix: s3Prefix(userId, instanceId),
    entries: manifest.config,
    filter: isSyncedConfigPath,
    hashContent: true,
    deletes,
    capped: true,
  };
  const mediaOpts: SyncSectionOptions = {
    localBase: localMediaDir(instanceId),
    prefix: s3MediaPrefix(userId, instanceId),
    entries: manifest.media,
    filter: isSyncedMediaPath,
    hashContent: false,
    deletes,
    capped: false,
  };
  const budget = new SyncBudget(quotaBytes(quotaMb));
  let config: SyncStats;
  let media: SyncStats;
  try {
    const configFiles = await scanSection(configOpts);
    const mediaFiles = await scanSection(mediaOpts);
    chargeTracked(budget, configOpts, configFiles);
    chargeTracked(budget, mediaOpts, mediaFiles);
    config = await syncSection(configOpts, configFiles, budget);
    media = await syncSection(mediaOpts, mediaFiles, budget);
  } finally {
    await saveManifest(instanceId, manifest);
  }
  // Only a deleting push sees the real total: autosave still counts files OBS
  // removed since the last stop, which would flag a user who is within quota.
  // A within-quota final push writes the total too, so an old flag clears.
  if (deletes) {
    if (budget.exceeded) await flagOverQuota(instanceId, "config push", budget);
    else await persistUsage(instanceId, budget.bytes);
  }

  const failed = config.failed + media.failed;
  const changed = config.uploaded + config.deleted + media.uploaded + media.deleted;
  if (changed > 0 || failed > 0) {
    log(failed > 0 ? "warn" : "info", "obs config synced to S3", { userId, instanceId, config, media });
  } else {
    debug("s3", `nothing changed for instance ${instanceId} (${config.skipped + media.skipped} files checked)`);
  }
  if (failed > 0) throw new Error(`${failed} file(s) failed to sync to S3`);
}

// Final push for a stopped container, then local cleanup. Retries the push,
// and only removes the local dir once it succeeded: the dir is the only copy
// of anything changed since the last successful push, and the next start on
// this node pushes it before pulling (see pullObsConfig).
export async function persistAndRemoveLocalConfig(
  userId: string,
  instanceId: string,
  quotaMb: number | null | undefined,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      await pushObsConfig(userId, instanceId, quotaMb);
      break;
    } catch (e) {
      if (attempt >= PUSH_ATTEMPTS) {
        log("error", "obs config push failed, keeping local config dir for the next start", {
          instanceId,
          attempts: attempt,
          error: (e as Error).message,
        });
        return false;
      }
      await Bun.sleep(attempt * 1000);
    }
  }

  await removeLocalConfig(instanceId).catch((e) =>
    log("warn", "failed to remove local config dir", { instanceId, error: (e as Error).message })
  );
  return true;
}

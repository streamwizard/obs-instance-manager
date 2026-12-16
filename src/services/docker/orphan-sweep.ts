// Nightly removal of what a deleted instance can leave behind on this node:
// an obs-instance-<id> container, and the /data/obs-configs/<id> dir that
// holds its OBS config, media and (while running) the Twitch stream key.
// Normally DELETE /instances/:id removes both; this catches a delete that
// failed half-way, a row removed outside the manager (an account deletion
// that cascaded), or a manager that was down at the time.
//
// "Orphaned" means rest-api answers 404 for the instance id. Any other
// failure (rest-api down, a 5xx) keeps the container and the dir, so an
// outage never deletes anything. The S3 prefixes are not swept here: the
// node only gets storage credentials for instances that still exist, so
// rest-api sweeps those with its own key.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { clearApiStopping, docker, markApiStopping, removeContainer, stopContainer } from "@/clients/docker";
import { getInstanceByIdAdmin } from "@/clients/streamwizard-api/instances";
import { removeLocalConfig } from "@/services/storage/obs-config";
import { configBaseDir } from "@/services/storage/obs-config/paths";
import { ORPHAN_SWEEP_GRACE_MS, ORPHAN_SWEEP_HOUR_UTC } from "@/utils/constants";
import { instanceIdFromContainerName } from "@/utils/container-name";
import { isUuid } from "@/clients/streamwizard-api/client";
import { isInstanceLocked } from "@/utils/instance-lock";
import { log } from "@/utils/logger";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface OrphanSweepResult {
  containers: string[];
  dirs: string[];
}

/** Runs the sweep once a day at ORPHAN_SWEEP_HOUR_UTC. */
export function startOrphanSweep(): void {
  const run = () =>
    sweepOrphans().catch((err) => log("error", "orphan sweep failed", { error: (err as Error).message }));
  setTimeout(() => {
    run();
    setInterval(run, DAY_MS);
  }, msUntilNextRun(Date.now()));
}

export function msUntilNextRun(now: number): number {
  const next = new Date(now);
  next.setUTCHours(ORPHAN_SWEEP_HOUR_UTC, 0, 0, 0);
  if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now;
}

export async function sweepOrphans(now = Date.now()): Promise<OrphanSweepResult> {
  // One lookup per instance id, shared by its container and its dir.
  const verdicts = new Map<string, Promise<boolean>>();
  const isOrphan = (id: string) => {
    let verdict = verdicts.get(id);
    if (!verdict) {
      verdict = getInstanceByIdAdmin(id).then(
        (row) => row === null,
        (err) => {
          log("warn", "orphan sweep: instance lookup failed, keeping it", { instanceId: id, error: (err as Error).message });
          return false;
        },
      );
      verdicts.set(id, verdict);
    }
    return verdict;
  };

  return { containers: await sweepContainers(now, isOrphan), dirs: await sweepDirs(now, isOrphan) };
}

async function sweepContainers(now: number, isOrphan: (id: string) => Promise<boolean>): Promise<string[]> {
  const containers = await docker.listContainers({ all: true, filters: { name: ["obs-instance-"] } });
  const removed: string[] = [];
  for (const container of containers) {
    const id = (container.Names ?? []).map(instanceIdFromContainerName).find((n): n is string => !!n);
    if (!id || isInstanceLocked(id)) continue;
    // A create inserts the row before the container, but leave anything young alone.
    if (now - container.Created * 1000 < ORPHAN_SWEEP_GRACE_MS) continue;
    if (!(await isOrphan(id))) continue;

    markApiStopping(container.Id);
    try {
      await stopContainer(container.Id);
      await removeContainer(container.Id);
      removed.push(id);
      log("info", "orphan sweep removed a container with no instance row", { instanceId: id, containerId: container.Id });
    } catch (err) {
      log("error", "orphan sweep failed to remove a container", { instanceId: id, error: (err as Error).message });
    } finally {
      clearApiStopping(container.Id);
    }
  }
  return removed;
}

async function sweepDirs(now: number, isOrphan: (id: string) => Promise<boolean>): Promise<string[]> {
  const base = configBaseDir();
  const entries = await readdir(base, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const removed: string[] = [];
  for (const entry of entries) {
    const id = entry.name;
    if (!entry.isDirectory() || !isUuid(id) || isInstanceLocked(id)) continue;
    const mtime = (await stat(join(base, id)).catch(() => null))?.mtimeMs;
    if (mtime === undefined || now - mtime < ORPHAN_SWEEP_GRACE_MS) continue;
    if (!(await isOrphan(id))) continue;

    try {
      await removeLocalConfig(id);
      removed.push(id);
      log("info", "orphan sweep removed a local config dir with no instance row", { instanceId: id });
    } catch (err) {
      log("error", "orphan sweep failed to remove a local config dir", { instanceId: id, error: (err as Error).message });
    }
  }
  return removed;
}

import type Docker from "dockerode";
import { hostname } from "node:os";
import { log } from "@/utils/logger";

// One bridge network per instance (SWIRL-420): an instance container is on its
// own network only, joined by this manager and the OBS_SHARED_CONTAINERS
// (e.g. rest-api and ingest), so no instance can reach another one's ports.
// Takes the dockerode client as a parameter so docker.ts can use it without a
// circular import and tests can pass a stub.

export const INSTANCE_NETWORK_LABEL = "streamwizard.obs-instance";

export interface NetworkPeers {
  // This manager's container. Must be connected, or the instance is unreachable.
  manager: string;
  // Best-effort: a missing one is logged and skipped.
  shared: string[];
}

export function instanceNetworkName(base: string, instanceId: string): string {
  return `${base}-${instanceId}`;
}

export function peersFromEnv(env: Record<string, string | undefined> = process.env): NetworkPeers {
  return {
    // In Docker the hostname is the container's short id.
    manager: env.OIM_CONTAINER_ID || hostname(),
    shared: (env.OBS_SHARED_CONTAINERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}

const statusOf = (err: any): number | undefined => err?.statusCode;
const alreadyConnected = (err: any) =>
  statusOf(err) === 409 || (statusOf(err) === 403 && /already exists/i.test(err?.message ?? ""));

async function connect(docker: Docker, network: string, container: string): Promise<void> {
  try {
    await docker.getNetwork(network).connect({ Container: container });
  } catch (err) {
    if (!alreadyConnected(err)) throw err;
  }
}

export async function connectPeers(docker: Docker, network: string, peers: NetworkPeers): Promise<void> {
  try {
    await connect(docker, network, peers.manager);
  } catch (err) {
    throw new Error(`cannot connect manager ${peers.manager} to ${network}: ${(err as Error).message}`);
  }
  for (const name of peers.shared) {
    try {
      await connect(docker, network, name);
    } catch (err) {
      log("warn", "shared container not connected to instance network", {
        network,
        container: name,
        error: (err as Error).message,
      });
    }
  }
}

// Creates (or reuses) the instance network and joins the peers to it.
export async function ensureInstanceNetwork(
  docker: Docker,
  base: string,
  instanceId: string,
  peers: NetworkPeers,
): Promise<string> {
  const name = instanceNetworkName(base, instanceId);
  try {
    await docker.getNetwork(name).inspect();
  } catch (err) {
    if (statusOf(err) !== 404) throw err;
    // shortcut: Docker's default address pool holds ~30 bridge networks per host; set default-address-pools in daemon.json before a node runs more instances than that.
    await docker.createNetwork({
      Name: name,
      Driver: "bridge",
      CheckDuplicate: true,
      Labels: { [INSTANCE_NETWORK_LABEL]: instanceId },
    });
  }
  await connectPeers(docker, name, peers);
  return name;
}

// Best-effort: disconnects whatever is still attached (manager, shared
// containers) and removes the network. Only touches networks carrying our
// label, never fails.
export async function removeInstanceNetwork(docker: Docker, name: string): Promise<void> {
  try {
    const network = docker.getNetwork(name);
    let info: any;
    try {
      info = await network.inspect();
    } catch (err) {
      if (statusOf(err) === 404) return;
      throw err;
    }
    if (!info?.Labels?.[INSTANCE_NETWORK_LABEL]) return;
    for (const id of Object.keys(info.Containers ?? {})) {
      await network.disconnect({ Container: id, Force: true }).catch((err: any) => {
        if (statusOf(err) !== 404) throw err;
      });
    }
    await network.remove().catch((err: any) => {
      if (statusOf(err) !== 404) throw err;
    });
  } catch (err) {
    log("warn", "instance network removal failed", { network: name, error: (err as Error).message });
  }
}

// Boot reconcile: re-joins the peers to the network of every instance that
// still has a container (the manager container may have been recreated), and
// removes networks whose instance container is gone.
export async function reconcileInstanceNetworks(
  docker: Docker,
  liveInstanceIds: Set<string>,
  peers: NetworkPeers,
): Promise<void> {
  const networks = await docker.listNetworks({ filters: { label: [INSTANCE_NETWORK_LABEL] } });
  for (const net of networks) {
    const instanceId = net.Labels?.[INSTANCE_NETWORK_LABEL];
    if (instanceId && liveInstanceIds.has(instanceId)) {
      await connectPeers(docker, net.Name, peers).catch((err) =>
        log("warn", "instance network peers not reconnected", { network: net.Name, error: (err as Error).message }),
      );
    } else {
      await removeInstanceNetwork(docker, net.Name);
    }
  }
}

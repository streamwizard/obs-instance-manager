// In-flight media uploads per instance. Uploads stream their body outside the
// instance lock, so a stop/delete aborts them here first instead of waiting
// for an owner-controlled body to finish (SWIRL-452).
const uploads = new Map<string, Set<AbortController>>();

// Null while another upload for the instance is in flight.
export function registerUpload(instanceId: string): AbortController | null {
  if (uploads.get(instanceId)?.size) return null;
  const ctl = new AbortController();
  uploads.set(instanceId, new Set([ctl]));
  return ctl;
}

export function unregisterUpload(instanceId: string, ctl: AbortController): void {
  const set = uploads.get(instanceId);
  set?.delete(ctl);
  if (set?.size === 0) uploads.delete(instanceId);
}

export function abortUploads(instanceId: string): void {
  for (const ctl of uploads.get(instanceId) ?? []) ctl.abort();
}

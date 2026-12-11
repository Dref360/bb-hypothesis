// Small parsers for tool output and settings.

export interface GpuSlot {
  index: number;
  name: string | null;
  /** The card's hardware id (`GPU-…`): the same physical card seen from two machines has the same uuid. */
  uuid?: string | null;
}

/**
 * The `gpus` setting: "" means auto-detect; otherwise a comma-separated list
 * of device indices such as "0,1,3". Returns null for "" and an error string
 * for anything malformed.
 */
export function parseGpuSetting(value: string): number[] | null | string {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parts = trimmed.split(",").map((part) => part.trim());
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return `gpus must be a comma-separated list of device indices like "0,1", got "${value}".`;
    }
    const index = Number(part);
    if (out.includes(index)) return `gpus lists device ${index} twice.`;
    out.push(index);
  }
  return out;
}

/** Output of `nvidia-smi --query-gpu=index,uuid,name --format=csv,noheader` (the uuid column is optional). */
export function parseNvidiaSmi(stdout: string): GpuSlot[] {
  const slots: GpuSlot[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 2 || !/^\d+$/.test(parts[0] ?? "")) continue;
    const hasUuid = /^GPU-/i.test(parts[1] ?? "");
    const name = parts.slice(hasUuid ? 2 : 1).join(", ").trim();
    slots.push({ index: Number(parts[0]), name: name || null, uuid: hasUuid ? (parts[1] as string) : null });
  }
  return slots;
}

/** `owner/name` from a GitHub remote URL (https, ssh or scp-like), else null. */
export function parseGithubRemote(url: string): string | null {
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match === null ? null : `${match[1]}/${match[2]}`;
}

// GPU slots across every machine that has a checkout of the research repo. Pure.
import type { GpuSlot } from "./parse.ts";

export interface Source {
  hostId: string;
  /** The machine's bb name, e.g. `gpu-docker`. */
  machine: string;
  /** Absolute checkout path on that machine. */
  path: string;
  connected: boolean;
  isDefault: boolean;
}

export interface Slot {
  hostId: string;
  machine: string;
  path: string;
  gpu: number;
  name: string | null;
  /** Identity of the physical card: its uuid when known, else machine + index. */
  key: string;
}

export function slotKey(hostId: string, gpu: number, uuid: string | null | undefined): string {
  return uuid ? uuid : `${hostId}:${gpu}`;
}

/** Slots in source order (the default source first). One card seen from two machines yields two slots with one key. */
export function buildSlots(perSource: { source: Source; gpus: GpuSlot[] }[]): Slot[] {
  const ordered = [...perSource].sort((a, b) => Number(b.source.isDefault) - Number(a.source.isDefault));
  return ordered
    .filter(({ source }) => source.connected)
    .flatMap(({ source, gpus }) =>
      gpus.map((gpu) => ({
        hostId: source.hostId,
        machine: source.machine,
        path: source.path,
        gpu: gpu.index,
        name: gpu.name,
        key: slotKey(source.hostId, gpu.index, gpu.uuid),
      })),
    );
}

/** The machine an issue asks for with a `runs-on:<machine>` label, if any. */
export function preferredMachine(labels: readonly string[]): string | null {
  const label = labels.find((name) => name.toLowerCase().startsWith("runs-on:"));
  return label ? label.slice("runs-on:".length).trim() || null : null;
}

export type SlotChoice =
  | { ok: true; slot: Slot }
  | { ok: false; reason: "no-gpus" | "all-busy" | "machine-unknown" | "machine-busy"; message: string };

/** First free slot, restricted to the preferred machine when the issue names one. */
export function pickSlot(slots: readonly Slot[], busyKeys: ReadonlySet<string>, preferred: string | null): SlotChoice {
  const candidates = preferred === null ? slots : slots.filter((slot) => slot.machine === preferred);
  if (preferred !== null && candidates.length === 0) {
    return { ok: false, reason: "machine-unknown", message: `The issue asks for machine "${preferred}", which has no connected checkout with GPUs.` };
  }
  if (candidates.length === 0) return { ok: false, reason: "no-gpus", message: "No connected machine reports a GPU." };
  const free = candidates.find((slot) => !busyKeys.has(slot.key));
  if (free) return { ok: true, slot: free };
  return preferred === null
    ? { ok: false, reason: "all-busy", message: `All ${new Set(candidates.map((slot) => slot.key)).size} GPU(s) are busy.` }
    : { ok: false, reason: "machine-busy", message: `Every GPU on ${preferred} is busy.` };
}

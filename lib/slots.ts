// GPU slots across every machine that has a checkout of the research repo. Pure.
import { z } from "zod";
import type { GpuSlot } from "./parse.ts";

/**
 * auto: auto-claim may start experiments here unattended. manual: only claims a
 * human starts (board, CLI). off: never used.
 */
export const MACHINE_MODES = ["auto", "manual", "off"] as const;
export type MachineMode = (typeof MACHINE_MODES)[number];
export const DEFAULT_MACHINE_MODE: MachineMode = "manual";

export const machineModesSchema = z.record(z.string().min(1), z.enum(MACHINE_MODES));

/** The machineModes setting: a JSON object `{ "<machine name>": "auto" | "manual" | "off" }`. */
export function parseMachineModes(text: string): Record<string, MachineMode> | string {
  if (text.trim() === "") return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'machineModes must be JSON like {"gpu-server": "auto", "my-desktop": "manual"}';
  }
  const parsed = machineModesSchema.safeParse(raw);
  return parsed.success ? parsed.data : `machineModes values must be one of ${MACHINE_MODES.join(", ")}`;
}

export function modeOf(modes: Record<string, MachineMode>, machine: string): MachineMode {
  return modes[machine] ?? DEFAULT_MACHINE_MODE;
}

export interface Source {
  hostId: string;
  /** The machine's bb name, e.g. `gpu-docker`. */
  machine: string;
  /** Absolute checkout path on that machine. */
  path: string;
  connected: boolean;
  isDefault: boolean;
  mode: MachineMode;
}

export interface Slot {
  hostId: string;
  machine: string;
  path: string;
  gpu: number;
  name: string | null;
  /** Identity of the physical card: its uuid when known, else machine + index. */
  key: string;
  mode: MachineMode;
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
        mode: source.mode,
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
  | { ok: false; reason: "no-gpus" | "all-busy" | "machine-unknown" | "machine-busy" | "no-auto-machine" | "machine-not-auto" | "machine-off"; message: string };

/**
 * First free slot, restricted to the preferred machine when the issue names one.
 * `off` machines are never used; an automatic claim only uses `auto` machines.
 */
export function pickSlot(
  slots: readonly Slot[],
  busyKeys: ReadonlySet<string>,
  preferred: string | null,
  options: { automatic?: boolean } = {},
): SlotChoice {
  const usable = slots.filter((slot) => slot.mode !== "off" && (!options.automatic || slot.mode === "auto"));
  if (preferred !== null && slots.some((slot) => slot.machine === preferred) && slots.filter((slot) => slot.machine === preferred).every((slot) => slot.mode === "off")) {
    return { ok: false, reason: "machine-off", message: `The issue asks for ${preferred}, which is off. Set it to manual or auto with \`bb hypothesis machines set ${preferred} <mode>\`.` };
  }
  if (options.automatic && preferred !== null && slots.some((slot) => slot.machine === preferred) && !usable.some((slot) => slot.machine === preferred)) {
    return { ok: false, reason: "machine-not-auto", message: `The issue asks for ${preferred}, which is not in auto mode; start it by hand.` };
  }
  if (options.automatic && preferred === null && usable.length === 0) {
    return { ok: false, reason: "no-auto-machine", message: "No connected machine is in auto mode." };
  }
  const candidates = preferred === null ? usable : usable.filter((slot) => slot.machine === preferred);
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

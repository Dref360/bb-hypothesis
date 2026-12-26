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

type SlotFailure = {
  ok: false;
  reason: "no-gpus" | "all-busy" | "machine-unknown" | "machine-busy" | "no-auto-machine" | "machine-not-auto" | "machine-off" | "too-few-gpus";
  message: string;
};
export type SlotChoice = { ok: true; slot: Slot } | SlotFailure;
export type SlotsChoice = { ok: true; slots: Slot[] } | SlotFailure;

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
  const choice = pickSlots(slots, busyKeys, preferred, 1, options);
  return choice.ok ? { ok: true, slot: choice.slots[0] as Slot } : choice;
}

/**
 * `count` free slots on one machine checkout (an experiment's runs share one
 * worktree), the first machine that has enough, in source order.
 */
export function pickSlots(
  slots: readonly Slot[],
  busyKeys: ReadonlySet<string>,
  preferred: string | null,
  count: number,
  options: { automatic?: boolean } = {},
): SlotsChoice {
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
  // One group per checkout, in source order; a card is listed once per group.
  const groups = new Map<string, Slot[]>();
  for (const slot of candidates) {
    const id = `${slot.hostId}\u0000${slot.path}`;
    const group = groups.get(id) ?? [];
    if (!group.some((other) => other.key === slot.key)) group.push(slot);
    groups.set(id, group);
  }
  for (const group of groups.values()) {
    const free = group.filter((slot) => !busyKeys.has(slot.key));
    if (free.length >= count) return { ok: true, slots: free.slice(0, count) };
  }
  const largest = Math.max(...[...groups.values()].map((group) => group.length));
  if (largest < count) {
    return {
      ok: false,
      reason: "too-few-gpus",
      message: `The issue asks for ${count} GPUs on one machine, but ${preferred === null ? "the largest machine has" : `${preferred} has`} ${largest}.`,
    };
  }
  if (count > 1) {
    return {
      ok: false,
      reason: preferred === null ? "all-busy" : "machine-busy",
      message: `No ${preferred === null ? "machine" : preferred} has ${count} free GPUs right now.`,
    };
  }
  return preferred === null
    ? { ok: false, reason: "all-busy", message: `All ${new Set(candidates.map((slot) => slot.key)).size} GPU(s) are busy.` }
    : { ok: false, reason: "machine-busy", message: `Every GPU on ${preferred} is busy.` };
}

import { describe, expect, it } from "vitest";
import { buildSlots, pickSlot, preferredMachine, type Source } from "../lib/slots.ts";

const local: Source = { hostId: "host_local", machine: "cachyos", path: "/repo", connected: true, isDefault: true, mode: "manual" };
const box: Source = { hostId: "host_box", machine: "gpu-docker", path: "/home/devuser/baal", connected: true, isDefault: false, mode: "auto" };
const card = { index: 0, name: "RTX 5070 Ti", uuid: "GPU-same" };

describe("GPU slots across machines", () => {
  it("lists the default checkout first and skips disconnected machines", () => {
    const slots = buildSlots([
      { source: box, gpus: [{ index: 0, name: "A100", uuid: "GPU-a" }, { index: 1, name: "A100", uuid: "GPU-b" }] },
      { source: local, gpus: [card] },
      { source: { ...box, hostId: "host_off", machine: "off", connected: false }, gpus: [card] },
    ]);
    expect(slots.map((slot) => `${slot.machine}:${slot.gpu}`)).toEqual(["cachyos:0", "gpu-docker:0", "gpu-docker:1"]);
    expect(slots[1]).toMatchObject({ hostId: "host_box", path: "/home/devuser/baal", key: "GPU-a" });
  });

  it("counts one physical card once, even when two machines see it", () => {
    const slots = buildSlots([{ source: local, gpus: [card] }, { source: box, gpus: [card] }]);
    const busy = new Set(["GPU-same"]);
    expect(pickSlot(slots, busy, null)).toEqual({ ok: false, reason: "all-busy", message: "All 1 GPU(s) are busy." });
    expect(pickSlot(slots, busy, "gpu-docker")).toMatchObject({ ok: false, reason: "machine-busy" });
  });

  it("honours runs-on, and falls back to the first free slot without it", () => {
    const slots = buildSlots([{ source: local, gpus: [card] }, { source: box, gpus: [{ index: 0, name: "A100", uuid: "GPU-a" }] }]);
    expect(pickSlot(slots, new Set(), null)).toMatchObject({ ok: true, slot: { machine: "cachyos" } });
    expect(pickSlot(slots, new Set(), "gpu-docker")).toMatchObject({ ok: true, slot: { machine: "gpu-docker", key: "GPU-a" } });
    expect(pickSlot(slots, new Set(["GPU-same"]), null)).toMatchObject({ ok: true, slot: { machine: "gpu-docker" } });
    expect(pickSlot(slots, new Set(), "nowhere")).toMatchObject({ ok: false, reason: "machine-unknown" });
    expect(preferredMachine(["hypothesis", "runs-on:gpu-docker"])).toBe("gpu-docker");
    expect(preferredMachine(["hypothesis"])).toBeNull();
  });

  it("applies machine modes", () => {
    const slots = buildSlots([{ source: local, gpus: [{ index: 0, name: "x", uuid: "GPU-l" }] }, { source: box, gpus: [{ index: 0, name: "y", uuid: "GPU-b" }] }]);
    expect(pickSlot(slots, new Set(), null)).toMatchObject({ ok: true, slot: { machine: "cachyos" } }); // by hand: manual is fine
    expect(pickSlot(slots, new Set(), null, { automatic: true })).toMatchObject({ ok: true, slot: { machine: "gpu-docker" } });
    expect(pickSlot(slots, new Set(["GPU-b"]), null, { automatic: true })).toMatchObject({ ok: false, reason: "all-busy" });
    expect(pickSlot(slots, new Set(), "cachyos", { automatic: true })).toMatchObject({ ok: false, reason: "machine-not-auto" });
    const allManual = slots.map((slot) => ({ ...slot, mode: "manual" as const }));
    expect(pickSlot(allManual, new Set(), null, { automatic: true })).toMatchObject({ ok: false, reason: "no-auto-machine" });
    const offDesktop = slots.map((slot) => (slot.machine === "cachyos" ? { ...slot, mode: "off" as const } : slot));
    expect(pickSlot(offDesktop, new Set(), "cachyos")).toMatchObject({ ok: false, reason: "machine-off" });
    expect(pickSlot(offDesktop, new Set(), null)).toMatchObject({ ok: true, slot: { machine: "gpu-docker" } });
  });
});

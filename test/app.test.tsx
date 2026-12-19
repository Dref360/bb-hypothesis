// @vitest-environment jsdom
import { fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it } from "vitest";
import type { Board, ThreadExperiment } from "../rpc-contract.ts";

const app = await loadPluginApp(() => import("../app.tsx"));

const card = (issue: number, column: Board["cards"][number]["column"], extra: Partial<Board["cards"][number]> = {}) => ({
  issue, title: `Idea ${issue}`, url: `https://github.com/baal-org/baal/issues/${issue}`, author: "Dref360", state: "open" as const, column,
  verdict: null, closedBy: null, specProblem: null, successBar: `bar ${issue}`, threadId: null, gpu: null, machine: null, budgetHours: 4, usedHours: null,
  activeRuns: 0, totalRuns: 0, commentUrl: null, ...extra,
});

const board: Board = {
  configured: true,
  projectId: null,
  repo: "baal-org/baal",
  error: null,
  autoClaim: false,
  machines: [{ name: "cachyos", mode: "manual", connected: true, isDefault: true }],
  gpus: [{ index: 0, name: "RTX 5070 Ti", issue: 306, repo: null, machines: ["cachyos"] }],
  cards: [
    card(307, "to-approve"),
    card(308, "queued"),
    card(306, "running", { threadId: "thr_306", gpu: 0, usedHours: 3.2, activeRuns: 1, totalRuns: 4 }),
    card(305, "review", { verdict: "refuted", threadId: "thr_305", commentUrl: "https://c/305", usedHours: 0.5, totalRuns: 10 }),
    card(304, "done", { state: "closed", verdict: "refuted" }),
  ],
  fetchedAt: 0,
};

describe("Experiments board", () => {
  it("draws every column, the GPU strip and the right actions", async () => {
    const calls: unknown[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        board: () => board,
        set_machine_mode: (input: unknown) => {
          calls.push(["set_machine_mode", input]);
          return { ok: true, message: "cachyos is now in off mode." };
        },
        approve: (input: unknown) => {
          calls.push(["approve", input]);
          return { ok: true, message: "Approved #307." };
        },
      },
    });
    await slot.findByText("baal-org/baal");
    for (const title of ["To approve", "Queued", "Running", "Needs review", "Done"]) expect(slot.getByRole("heading", { name: title })).toBeTruthy();
    expect(slot.getByTitle("RTX 5070 Ti").textContent).toBe("0#306"); // GPU 0 is busy with #306
    expect(slot.getByText("3.2h/4h")).toBeTruthy(); // budget meter on the running card
    // The only GPU is busy, so a queued issue cannot start now.
    expect((slot.getByRole("button", { name: /Start now/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(slot.getByRole("button", { name: /Accept/ })).toBeTruthy();

    // Machine chips show the mode; clicking cycles it.
    fireEvent.click(slot.getByRole("button", { name: /cachyos\s*manual/ }));
    await slot.findByText("Idea 307");
    fireEvent.click(slot.getByRole("button", { name: /Approve/ }));
    await slot.findByText("Idea 307");
    expect(calls).toEqual([["set_machine_mode", { machine: "cachyos", mode: "off" }], ["approve", { issue: 307 }]]);
    slot.lifecycle.unmount();
  });

  it("switches research projects, and scopes actions to the project the board shows", async () => {
    const calls: unknown[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        board: () => ({ ...board, projectId: "proj_baal" }),
        projects: () => ({
          active: "proj_baal",
          tracked: [{ id: "proj_baal", name: "baal" }, { id: "proj_vision", name: "vision" }],
          others: [{ id: "proj_notes", name: "notes" }],
        }),
        select_project: (input: unknown) => {
          calls.push(["select_project", input]);
          return { ok: true, message: "Showing vision." };
        },
        forget_project: (input: unknown) => {
          calls.push(["forget_project", input]);
          return { ok: true, message: "No longer tracking that project." };
        },
        approve: (input: unknown) => {
          calls.push(["approve", input]);
          return { ok: true, message: "Approved #307." };
        },
      },
    });
    const picker = (await slot.findByRole("combobox", { name: "Research project" })) as HTMLSelectElement;
    expect(picker.value).toBe("proj_baal");
    expect(Array.from(picker.options).map((option) => option.textContent)).toEqual(["baal", "vision", "+ notes"]);

    fireEvent.change(picker, { target: { value: "proj_vision" } });
    await slot.findByText("Idea 307");
    fireEvent.change(picker, { target: { value: "add:proj_notes" } });
    await slot.findByText("Idea 307");
    fireEvent.click(slot.getByRole("button", { name: "Stop tracking baal" }));
    await slot.findByText("Idea 307");
    fireEvent.click(slot.getByRole("button", { name: /Approve/ }));
    await slot.findByText("Idea 307");
    expect(calls).toEqual([
      ["select_project", { projectId: "proj_vision" }],
      ["select_project", { projectId: "proj_notes" }],
      ["forget_project", { projectId: "proj_baal" }],
      ["approve", { issue: 307, projectId: "proj_baal" }],
    ]);
    slot.lifecycle.unmount();
  });

  it("explains an unconfigured plugin instead of an empty board", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: { board: () => ({ ...board, configured: false, error: "No research project is configured.", cards: [], gpus: [] }) },
    });
    await slot.findByText("Pick the research project first.");
    expect(slot.getByText("No research project is configured.")).toBeTruthy();
    slot.lifecycle.unmount();
  });
});

describe("experiment thread surfaces", () => {
  const experiment: ThreadExperiment = {
    issue: 306, title: "Warm-start BALD", url: "https://github.com/baal-org/baal/issues/306", status: "running", verdict: null, closedBy: null,
    metric: "macro F1", successBar: "warm start beats cold start on 3 seeds", budgetHours: 4, usedHours: 1.5, activeRuns: 2, totalRuns: 3,
    gpu: 0, environment: "shared environment at /repo/.venv: ready", commentUrl: null, pushedBranch: null,
  };

  it("shows the hypothesis, bar, budget and GPU in the context card", async () => {
    const section = app.threadContextCardSections[0]!;
    expect(section.title).toBe("Hypothesis");
    const slot = renderSlot(section as never, { threadId: "thr_306", projectId: "p", environment: null } as never, {
      rpc: { experiments_by_thread: (input: unknown) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, key === "thr_306" ? experiment : null])) },
    });
    await slot.findByText("#306 Warm-start BALD");
    expect(slot.getByText("warm start beats cold start on 3 seeds")).toBeTruthy();
    expect(slot.getByText(/^1.5h of 4h used/).textContent).toBe("1.5h of 4h used2 running"); // label + trailing
    expect(slot.getByText("GPU 0")).toBeTruthy();
    expect(slot.queryByText(/shared environment/)).toBeNull(); // a ready environment is not worth a row
    slot.lifecycle.unmount();
  });
});

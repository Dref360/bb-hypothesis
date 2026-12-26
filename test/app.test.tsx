// @vitest-environment jsdom
import { fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it } from "vitest";
import type { Board, ThreadExperiment } from "../rpc-contract.ts";

const app = await loadPluginApp(() => import("../app.tsx"));

const card = (issue: number, column: Board["cards"][number]["column"], extra: Partial<Board["cards"][number]> = {}) => ({
  issue, title: `Idea ${issue}`, url: `https://github.com/baal-org/baal/issues/${issue}`, author: "Dref360", state: "open" as const, column,
  verdict: null, closedBy: null, specProblem: null, successBar: `bar ${issue}`, threadId: null, gpu: null, machine: null, budgetHours: 4, usedHours: null,
  activeRuns: 0, totalRuns: 0, commentUrl: null, gpus: [] as number[], subproject: null as string | null, ...extra,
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
  subprojects: [],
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

  it("files a hypothesis with a sub-project and a GPU count, and shows both on cards", async () => {
    const calls: unknown[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        board: () => ({
          ...board,
          subprojects: ["action_recognition", "detection"],
          cards: [...board.cards, card(309, "running", { threadId: "thr_309", gpu: 2, gpus: [2, 3], subproject: "detection" })],
        }),
        create_hypothesis: (input: unknown) => {
          calls.push(input);
          return { issue: 310, url: "https://github.com/baal-org/baal/issues/310" };
        },
      },
    });
    await slot.findByText("Idea 309");
    expect(slot.getByText("detection")).toBeTruthy(); // sub-project chip
    expect(slot.getByText("GPUs 2, 3")).toBeTruthy();

    fireEvent.click(slot.getByRole("button", { name: /New hypothesis/ }));
    const picker = (await slot.findByRole("combobox", { name: "Sub-project" })) as HTMLSelectElement;
    expect(Array.from(picker.options).map((option) => option.value)).toEqual(["", "action_recognition", "detection"]);
    fireEvent.change(slot.getByLabelText("Title"), { target: { value: "Bigger clips help" } });
    fireEvent.change(slot.getByLabelText(/^Hypothesis/), { target: { value: "32-frame clips beat 16" } });
    fireEvent.change(slot.getByLabelText(/^Metric and slice/), { target: { value: "top-1 on val" } });
    fireEvent.change(slot.getByLabelText(/^Success bar/), { target: { value: "+1pt on 3 seeds" } });
    fireEvent.change(slot.getByLabelText("GPUs"), { target: { value: "2" } });
    const file = slot.getByRole("button", { name: "File hypothesis" }) as HTMLButtonElement;
    expect(file.disabled).toBe(true); // the sub-project is required once the repo has some
    fireEvent.change(picker, { target: { value: "action_recognition" } });
    expect(file.disabled).toBe(false);
    fireEvent.click(file);
    await slot.findByText("Idea 309");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([
      { title: "Bigger clips help", hypothesis: "32-frame clips beat 16", metric: "top-1 on val", successBar: "+1pt on 3 seeds", gpus: 2, subproject: "action_recognition" },
    ]);
    slot.lifecycle.unmount();
  });

  it("starts the setup agent for the project the board shows", async () => {
    const calls: unknown[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        board: () => ({ ...board, projectId: "proj_baal" }),
        start_setup: (input: unknown) => {
          calls.push(input);
          return { ok: true, message: "Started setup for baal.", threadId: "thr_setup1", reused: false };
        },
      },
    });
    await slot.findByText("Idea 307");
    fireEvent.click(slot.getByRole("button", { name: /Setup/ }));
    await slot.findByText("Idea 307");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([{ projectId: "proj_baal" }]);
    slot.lifecycle.unmount();
  });

  it("offers Quick Start on an empty board, and in the header once there are hypotheses", async () => {
    const calls: unknown[] = [];
    const start_quickstart = (input: unknown) => {
      calls.push(input);
      return { ok: true, message: "Started Quick Start for baal.", threadId: "thr_q", reused: false };
    };
    const empty = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { board: () => ({ ...board, projectId: "proj_baal", cards: [] }), start_quickstart } });
    await empty.findByText("No hypotheses yet.");
    fireEvent.click(empty.getByRole("button", { name: /Quick Start/ })); // the only one: the header hides it on an empty board
    await empty.findByText("No hypotheses yet.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([{ projectId: "proj_baal" }]);
    empty.lifecycle.unmount();

    const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { board: () => board, start_quickstart } });
    await full.findByText("Idea 307");
    expect(full.queryByText("No hypotheses yet.")).toBeNull();
    expect(full.getAllByRole("button", { name: /Quick Start/ })).toHaveLength(1);
    full.lifecycle.unmount();
  });

  it("offers setup when the board cannot read the repo", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: { board: () => ({ ...board, error: "gh is not logged in.", cards: [], gpus: [] }) },
    });
    await slot.findByText("The board could not read GitHub.");
    expect(slot.getByRole("button", { name: /Setup/ })).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("explains an unconfigured plugin instead of an empty board", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: { board: () => ({ ...board, configured: false, error: "No research project is configured.", cards: [], gpus: [] }) },
    });
    await slot.findByText("Pick the research project first.");
    expect(slot.getByText("No research project is configured.")).toBeTruthy();
    expect(slot.queryByRole("button", { name: /Setup/ })).toBeNull(); // no project to set up yet
    slot.lifecycle.unmount();
  });
});

describe("experiment thread surfaces", () => {
  const experiment: ThreadExperiment = {
    issue: 306, title: "Warm-start BALD", url: "https://github.com/baal-org/baal/issues/306", status: "running", verdict: null, closedBy: null,
    metric: "macro F1", successBar: "warm start beats cold start on 3 seeds", budgetHours: 4, usedHours: 1.5, activeRuns: 2, totalRuns: 3,
    gpu: 0, gpus: [0], queuedRuns: 0, subproject: null, environment: "shared environment at /repo/.venv: ready", commentUrl: null, pushedBranch: null,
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

  it("shows the sub-project, every GPU held and the queue", async () => {
    const section = app.threadContextCardSections[0]!;
    const held: ThreadExperiment = { ...experiment, gpu: 0, gpus: [0, 1], queuedRuns: 3, subproject: "action_recognition" };
    const slot = renderSlot(section as never, { threadId: "thr_306", projectId: "p", environment: null } as never, {
      rpc: { experiments_by_thread: (input: unknown) => Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, held])) },
    });
    await slot.findByText("#306 Warm-start BALD");
    expect(slot.getByText("action_recognition")).toBeTruthy();
    expect(slot.getByText("GPUs 0, 1")).toBeTruthy();
    expect(slot.getByText(/3 queued/)).toBeTruthy();
    slot.lifecycle.unmount();
  });
});

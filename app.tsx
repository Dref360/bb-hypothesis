// bb-plugin-hypothesis: frontend entry.
//
// Three surfaces, all reading the server through rpc-contract.ts and
// refreshed by its tags (the server invalidates them on every change):
// - the Experiments board, a sidebar panel with one column per stage;
// - a "Hypothesis" section in each experiment thread's context card;
// - a small `#305 · 32m/4h` badge on experiment threads in the thread list.
import { useEffect, useMemo, useState } from "react";
import type * as React from "react";
import type { FormEvent, ReactNode } from "react";
import {
  definePluginApp,
  experimental_THREAD_INFO_SECTION_GROUPS,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useRpcKeyedQuery,
  experimental_useRpcQuery,
  useBbNavigate,
  useRpc,
  type ExperimentalBadge,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { COLUMNS, rpcContract, type Board, type Card, type Column, type Projects, type ThreadExperiment } from "./rpc-contract";

const PLUGIN_ID = "hypothesis";
const DOCS_URL = "https://dref360.github.io/bb-hypothesis/";

const COLUMN_TITLES: Record<Column, { title: string; hint: string }> = {
  "to-approve": { title: "To approve", hint: "Filed, waiting for a human to triage" },
  queued: { title: "Queued", hint: "Approved, waiting for a free GPU" },
  running: { title: "Running", hint: "An agent is testing it" },
  review: { title: "Needs review", hint: "Verdict posted; close the issue to accept it" },
  done: { title: "Done", hint: "Closed" },
};

const VERDICT_STYLE: Record<string, { glyph: string; className: string }> = {
  confirmed: { glyph: "✓", className: "text-emerald-600 dark:text-emerald-400" },
  refuted: { glyph: "✗", className: "text-red-600 dark:text-red-400" },
  inconclusive: { glyph: "~", className: "text-muted-foreground" },
  "eval-violation": { glyph: "!", className: "text-amber-600 dark:text-amber-400" },
};

function hours(value: number): string {
  if (value < 1) return `${Math.round(value * 60)}m`;
  return `${value.toFixed(value < 10 ? 1 : 0)}h`;
}

function budgetLabel(used: number | null, budget: number | null): string | null {
  if (used === null || budget === null) return budget === null ? null : `${budget}h budget`;
  return `${hours(used)}/${budget}h`;
}

function useProjects() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "projects", input: {} });
}

const ADD_PREFIX = "add:";

/**
 * Picks the research project the board shows. Every tracked project stays
 * live (auto-claim, budget, watchdog); this only changes the view and the CLI
 * default. Untracked bb projects with a checkout can be added from here.
 */
function ProjectSwitcher() {
  const { data: projects } = useProjects();
  const action = useAction();
  if (projects === undefined) return null;
  const { active, tracked, others } = projects as Projects;
  const select = (projectId: string) => action.run(`project#${projectId}`, () => action.rpc.call("select_project", { projectId }));
  const activeName = tracked.find((project) => project.id === active)?.name ?? null;
  return (
    <div className="inline-flex items-center gap-1">
      <select
        aria-label="Research project"
        title="Research project shown on the board. Every tracked project keeps running."
        className="h-8 max-w-56 rounded-md border bg-background px-2 text-sm font-medium"
        value={active ?? ""}
        disabled={action.pending !== null}
        onChange={(event) => {
          const value = event.target.value;
          if (value !== "") void select(value.startsWith(ADD_PREFIX) ? value.slice(ADD_PREFIX.length) : value);
        }}
      >
        {active === null ? <option value="">Pick a research project…</option> : null}
        {tracked.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
        {others.length > 0 ? (
          <optgroup label="Add a research project">
            {others.map((project) => (
              <option key={project.id} value={`${ADD_PREFIX}${project.id}`}>
                + {project.name}
              </option>
            ))}
          </optgroup>
        ) : null}
      </select>
      {active !== null && tracked.length > 1 ? (
        <HintButton
          size="sm"
          variant="ghost"
          className="h-8 px-2"
          aria-label={`Stop tracking ${activeName ?? active}`}
          hint={`Stop tracking ${activeName ?? active}: no more auto-claim there. Running experiments keep going until they report.`}
          disabled={action.pending !== null}
          onClick={() => action.run(`forget#${active}`, () => action.rpc.call("forget_project", { projectId: active }))}
        >
          <span aria-hidden className="text-base leading-none">×</span>
        </HintButton>
      ) : null}
    </div>
  );
}

function useBoard() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "board", input: { refresh: false } });
}

/** Runs one board action and reports the outcome as a toast. */
function useAction() {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState<string | null>(null);
  async function run(key: string, action: () => Promise<{ message: string }>) {
    setPending(key);
    try {
      const result = await action();
      toast.success(result.message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(null);
    }
  }
  return { rpc, pending, run };
}

// ---------------------------------------------------------------------------
// Board.

/** A button with a hover hint. The hint sits on a wrapper so it also shows while the button is disabled. */
function HintButton({ hint, ...props }: React.ComponentProps<typeof Button> & { hint: string }) {
  return (
    <span title={hint} className="inline-flex">
      <Button {...props} />
    </span>
  );
}

function VerdictChip({ verdict, closedBy }: { verdict: string; closedBy: string | null }) {
  const style = VERDICT_STYLE[verdict] ?? { glyph: "·", className: "text-muted-foreground" };
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs font-medium", style.className)}>
      <span aria-hidden>{style.glyph}</span>
      {verdict}
      {closedBy === "watchdog" || closedBy === "failure" ? <span className="text-muted-foreground">({closedBy})</span> : null}
    </span>
  );
}

function BudgetMeter({ used, budget }: { used: number; budget: number }) {
  const fraction = Math.min(1, budget > 0 ? used / budget : 0);
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" title={`${hours(used)} of ${budget}h experiment-hours used`}>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full", fraction >= 0.9 ? "bg-red-500" : fraction >= 0.75 ? "bg-amber-500" : "bg-primary")}
          style={{ width: `${Math.max(2, fraction * 100)}%` }}
        />
      </div>
      <span className="tabular-nums">{budgetLabel(used, budget)}</span>
    </div>
  );
}

/** The project an action targets: the one the board showed, so a switch made meanwhile cannot redirect it. */
type Scope = { projectId?: string };
const scopeOf = (board: Board): Scope => (board.projectId ? { projectId: board.projectId } : {});

function IssueCard({ card, freeGpu, action, scope }: { card: Card; freeGpu: boolean; action: ReturnType<typeof useAction>; scope: Scope }) {
  const navigate = useBbNavigate();
  const busy = action.pending?.endsWith(`#${card.issue}`) ?? false;
  const openIssue = () => navigate.openUrl(card.url);
  const buttons: ReactNode[] = [];
  const small = "h-7 px-2 text-xs";
  if (card.threadId) {
    buttons.push(
      <Button key="thread" size="sm" variant="outline" className={small} onClick={() => navigate.toThread(card.threadId as string)}>
        <Icon name="MessageSquare" /> Thread
      </Button>,
    );
  }
  if (card.column === "to-approve") {
    buttons.push(
      <HintButton
        key="approve"
        size="sm"
        className={small}
        disabled={busy || card.specProblem !== null}
        hint={card.specProblem ?? "Add the approved label so an agent may claim it"}
        onClick={() => action.run(`approve#${card.issue}`, () => action.rpc.call("approve", { issue: card.issue, ...scope }))}
      >
        <Icon name="Check" /> Approve
      </HintButton>,
    );
  }
  if (card.column === "queued") {
    buttons.push(
      <HintButton
        key="claim"
        size="sm"
        className={small}
        disabled={busy || !freeGpu}
        hint={freeGpu ? "Claim it now and start an experiment thread" : "Every GPU is busy"}
        onClick={() => action.run(`claim#${card.issue}`, () => action.rpc.call("claim", { issue: card.issue, ...scope }))}
      >
        <Icon name="Play" /> Start now
      </HintButton>,
    );
  }
  if (card.column === "running") {
    buttons.push(
      <HintButton
        key="release"
        size="sm"
        variant="ghost"
        className={small}
        disabled={busy}
        hint="Stop its runs and thread, and free the issue"
        onClick={() => {
          if (window.confirm(`Release #${card.issue}? Its runs and thread stop, and unpushed work stays in the worktree.`)) {
            void action.run(`release#${card.issue}`, () => action.rpc.call("release", { issue: card.issue, ...scope }));
          }
        }}
      >
        <Icon name="Square" /> Release
      </HintButton>,
    );
  }
  if (card.column === "review") {
    if (card.commentUrl) {
      buttons.push(
        <Button key="verdict" size="sm" variant="outline" className={small} onClick={() => navigate.openUrl(card.commentUrl as string)}>
          <Icon name="FileText" /> Verdict
        </Button>,
      );
    }
    buttons.push(
      <HintButton
        key="accept"
        size="sm"
        className={small}
        disabled={busy}
        hint="Close the issue to accept the verdict; its thread and worktree are cleaned up"
        onClick={() => action.run(`accept#${card.issue}`, () => action.rpc.call("accept", { issue: card.issue, ...scope }))}
      >
        <Icon name="CircleCheck" /> Accept
      </HintButton>,
    );
  }

  return (
    <li className="space-y-2 rounded-lg border bg-card p-3 text-card-foreground shadow-sm">
      <div className="flex items-start gap-2">
        <button type="button" onClick={openIssue} className="min-w-0 flex-1 text-left text-sm font-medium leading-snug hover:underline">
          <span className="text-muted-foreground">#{card.issue}</span> {card.title}
        </button>
        {card.verdict ? <VerdictChip verdict={card.verdict} closedBy={card.closedBy} /> : null}
      </div>
      {card.successBar ? <p className="line-clamp-3 text-xs text-muted-foreground">{card.successBar}</p> : null}
      {card.specProblem ? (
        <p className="flex items-start gap-1 text-xs text-amber-600 dark:text-amber-400">
          <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" />
          {card.specProblem}
        </p>
      ) : null}
      {card.column === "running" && card.usedHours !== null && card.budgetHours !== null ? (
        <BudgetMeter used={card.usedHours} budget={card.budgetHours} />
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>@{card.author}</span>
        {card.subproject ? <span className="rounded bg-muted px-1.5 font-medium text-foreground/80">{card.subproject}</span> : null}
        {card.gpu !== null ? <span>{card.machine ? `${card.machine} · ` : ""}{card.gpus.length > 1 ? `GPUs ${card.gpus.join(", ")}` : `GPU ${card.gpu}`}</span> : null}
        {card.totalRuns > 0 ? <span>{card.activeRuns > 0 ? `${card.activeRuns} of ${card.totalRuns} runs active` : `${card.totalRuns} runs`}</span> : null}
        {card.column !== "running" ? <span>{budgetLabel(card.usedHours, card.budgetHours)}</span> : null}
      </div>
      {buttons.length > 0 ? <div className="flex flex-wrap gap-1.5">{buttons}</div> : null}
    </li>
  );
}

const NEXT_MODE = { auto: "manual", manual: "off", off: "auto" } as const;
const MODE_HINT = {
  auto: "auto: runs approved issues unattended",
  manual: "manual: only experiments you start",
  off: "off: never used",
} as const;

/** One chip per machine with a checkout; clicking cycles auto → manual → off. */
function MachineStrip({ board, action }: { board: Board; action: ReturnType<typeof useAction> }) {
  if (board.machines.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">Machines</span>
      {board.machines.map((machine) => {
        const next = NEXT_MODE[machine.mode];
        return (
          <button
            key={machine.name}
            type="button"
            disabled={action.pending !== null}
            title={`${MODE_HINT[machine.mode]}${machine.connected ? "" : " · offline"}. Click to switch to ${next}.`}
            onClick={() => action.run(`mode#${machine.name}`, () => action.rpc.call("set_machine_mode", { machine: machine.name, mode: next }))}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 hover:bg-muted",
              machine.mode === "auto" && "border-emerald-500/50 bg-emerald-500/10",
              machine.mode === "off" && "text-muted-foreground line-through",
              !machine.connected && "opacity-60",
            )}
          >
            <span className={cn("size-1.5 rounded-full", machine.connected ? "bg-emerald-500" : "bg-muted-foreground")} aria-hidden />
            {machine.name}
            <span className="font-medium">{machine.mode}</span>
          </button>
        );
      })}
    </div>
  );
}

function GpuStrip({ board }: { board: Board }) {
  if (board.gpus.length === 0) return null;
  const multiMachine = new Set(board.gpus.flatMap((gpu) => gpu.machines)).size > 1;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">GPUs</span>
      {board.gpus.map((gpu, position) => (
        <span
          key={`${gpu.machines.join("+")}-${gpu.index}-${position}`}
          title={[gpu.name, gpu.machines.length > 1 ? `one card, reachable from ${gpu.machines.join(" and ")}` : null, gpu.repo ? `held by ${gpu.repo}#${gpu.issue}` : null].filter(Boolean).join(" · ") || undefined}
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-2 py-0.5",
            gpu.issue === null ? "text-muted-foreground" : gpu.repo ? "border-muted-foreground/40 bg-muted" : "border-primary/40 bg-primary/10",
          )}
        >
          <Icon name="hypothesis/chip" className="size-3.5" />
          {multiMachine ? `${gpu.machines.join(" / ")} · ${gpu.index}` : gpu.index}
          <span>{gpu.issue === null ? "free" : gpu.repo ? `${gpu.repo.split("/").pop()}#${gpu.issue}` : `#${gpu.issue}`}</span>
        </span>
      ))}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="font-medium">{label}</span>
      {hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
      {children}
    </label>
  );
}

const textareaClass =
  "flex min-h-[72px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

const EMPTY_FORM = { title: "", subproject: "", hypothesis: "", metric: "", successBar: "", baseline: "", budgetHours: "", gpus: "", notes: "" };

function NewHypothesisDialog({ open, onOpenChange, scope, subprojects }: { open: boolean; onOpenChange: (open: boolean) => void; scope: Scope; subprojects: string[] }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [submitting, setSubmitting] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value }));
  const budget = form.budgetHours.trim() === "" ? undefined : Number(form.budgetHours);
  const budgetInvalid = budget !== undefined && (!Number.isFinite(budget) || budget <= 0 || budget > 1000);
  const gpus = form.gpus.trim() === "" ? undefined : Number(form.gpus);
  const gpusInvalid = gpus !== undefined && (!Number.isInteger(gpus) || gpus < 1 || gpus > 64);
  const needsSubproject = subprojects.length > 0;
  const ready =
    form.title.trim().length >= 3 && form.hypothesis.trim() && form.metric.trim() && form.successBar.trim() && !budgetInvalid && !gpusInvalid && (!needsSubproject || form.subproject !== "");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setSubmitting(true);
    try {
      const created = await rpc.call("create_hypothesis", {
        title: form.title.trim(),
        hypothesis: form.hypothesis,
        metric: form.metric,
        successBar: form.successBar,
        ...(form.baseline.trim() ? { baseline: form.baseline } : {}),
        ...(budget !== undefined ? { budgetHours: budget } : {}),
        ...(gpus !== undefined ? { gpus } : {}),
        ...(needsSubproject ? { subproject: form.subproject } : {}),
        ...(form.notes.trim() ? { notes: form.notes } : {}),
        ...scope,
      });
      toast.success(`Filed #${created.issue}. Approve it when it's ready to run.`, {
        action: { label: "Open", onClick: () => navigate.openUrl(created.url) },
      });
      setForm(EMPTY_FORM);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>New hypothesis</DialogTitle>
          <DialogDescription>
            Pre-register the claim and the bar before any run. Files a GitHub issue labelled <code>hypothesis</code>; an agent claims it only after it is approved.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <Field label="Title">
            <Input value={form.title} onChange={set("title")} placeholder="More MC samples for BALD improve F1" required />
          </Field>
          {needsSubproject ? (
            <Field label="Sub-project" hint="Its RESEARCH.md decides the commands, paths and environment.">
              <select className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={form.subproject} onChange={set("subproject")} required aria-label="Sub-project">
                <option value="">Pick a sub-project…</option>
                {subprojects.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label="Hypothesis" hint="One falsifiable claim: what change, and what effect.">
            <textarea className={textareaClass} value={form.hypothesis} onChange={set("hypothesis")} required />
          </Field>
          <Field label="Metric and slice" hint="The metric and the evaluation slice it is measured on.">
            <Input value={form.metric} onChange={set("metric")} placeholder="Macro F1 on the MNIST test split, averaged over the learning curve" required />
          </Field>
          <Field label="Success bar" hint="What counts as confirmed: comparison, threshold, seeds. Locked when an agent claims it.">
            <textarea className={textareaClass} value={form.successBar} onChange={set("successBar")} required />
          </Field>
          <div className="grid gap-3 sm:grid-cols-[1fr_7rem_5rem]">
            <Field label="Baseline (optional)">
              <Input value={form.baseline} onChange={set("baseline")} />
            </Field>
            <Field label="Budget (GPU-h)">
              <Input value={form.budgetHours} onChange={set("budgetHours")} placeholder="48" inputMode="decimal" aria-invalid={budgetInvalid} />
            </Field>
            <Field label="GPUs">
              <Input value={form.gpus} onChange={set("gpus")} placeholder="1" inputMode="numeric" aria-invalid={gpusInvalid} title="GPUs the experiment holds, all on one machine" />
            </Field>
          </div>
          <Field label="Notes (optional)" hint="Pointers, prior issues, things not to try.">
            <textarea className={textareaClass} value={form.notes} onChange={set("notes")} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready || submitting}>
              {submitting ? "Filing…" : "File hypothesis"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** While the board is open, re-read every minute so changes made on GitHub show up. */
const BOARD_POLL_MS = 60_000;

function ExperimentsBoard() {
  const { data: board, error, isLoading, refetch } = useBoard();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refetch();
    }, BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refetch]);
  const action = useAction();
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState("");

  const byColumn = useMemo(() => {
    const out = Object.fromEntries(COLUMNS.map((column) => [column, [] as Card[]])) as Record<Column, Card[]>;
    const needle = filter.trim().toLowerCase();
    for (const card of board?.cards ?? []) {
      if (needle && !`${card.issue} ${card.title} ${card.successBar ?? ""} ${card.verdict ?? ""} ${card.subproject ?? ""}`.toLowerCase().includes(needle)) continue;
      out[card.column].push(card);
    }
    return out;
  }, [board, filter]);
  const freeGpu = (board?.gpus.length ?? 0) === 0 || (board?.gpus.some((gpu) => gpu.issue === null) ?? false);

  if (isLoading && board === undefined) return <div className="p-5 text-sm text-muted-foreground">Loading experiments…</div>;
  if (board === undefined) {
    return <div className="p-5 text-sm text-red-600">Could not load the board: {error?.message ?? "unknown error"}</div>;
  }
  if (!board.configured || board.error) {
    return (
      <div className="mx-auto max-w-xl space-y-2 p-5 text-sm">
        <ProjectSwitcher />
        <p className="font-medium">{board.configured ? "The board could not read GitHub." : "Pick the research project first."}</p>
        {board.configured ? null : <p className="text-muted-foreground">Choose the bb project that holds your research repo in the picker above.</p>}
        <p className="text-muted-foreground">{board.error}</p>
        {board.configured ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <AssistantButton kind="setup" scope={scopeOf(board)} variant="default" />
            <span className="text-muted-foreground">
              or run <code>bb hypothesis doctor</code> in a thread for the full checklist.
            </span>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4 md:p-5">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <ProjectSwitcher />
          <span className="font-medium">{board.repo}</span>
          <span className="text-xs text-muted-foreground">
            {board.autoClaim
              ? `Auto-claim on for ${board.machines.filter((machine) => machine.mode === "auto" && machine.connected).map((machine) => machine.name).join(", ")}: approved issues start there when a GPU is free`
              : "Auto-claim off: no machine is in auto mode, so start queued issues by hand"}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter…" className="h-8 w-44" aria-label="Filter hypotheses" />
          <AssistantButton kind="setup" scope={scopeOf(board)} />
          {board.cards.length > 0 ? <AssistantButton kind="quickstart" scope={scopeOf(board)} /> : null}
          <Button size="sm" onClick={() => setCreating(true)}>
            <Icon name="Plus" /> New hypothesis
          </Button>
        </div>
      </div>
      <MachineStrip board={board} action={action} />
      <GpuStrip board={board} />
      {board.cards.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed p-4 text-sm">
          <div className="min-w-0 flex-1">
            <p className="font-medium">No hypotheses yet.</p>
            <p className="text-muted-foreground">Quick Start reads the repo, proposes a few simple first hypotheses (a baseline reproducibility check, a one-knob change) and files the ones you pick.</p>
          </div>
          <AssistantButton kind="quickstart" scope={scopeOf(board)} variant="default" />
        </div>
      ) : null}
      <div className="grid min-h-0 flex-1 auto-cols-[minmax(15rem,1fr)] grid-flow-col gap-3 overflow-x-auto pb-2">
        {COLUMNS.map((column) => (
          <section key={column} className="flex min-h-0 flex-col rounded-lg bg-muted/40 p-2" aria-label={COLUMN_TITLES[column].title}>
            <header className="flex items-baseline gap-2 px-1 pb-2" title={COLUMN_TITLES[column].hint}>
              <h2 className="text-sm font-semibold">{COLUMN_TITLES[column].title}</h2>
              <span className="text-xs text-muted-foreground">{byColumn[column].length}</span>
            </header>
            {byColumn[column].length === 0 ? (
              <p className="px-1 text-xs text-muted-foreground">{COLUMN_TITLES[column].hint}.</p>
            ) : (
              <ul className="min-h-0 space-y-2 overflow-y-auto">
                {byColumn[column].map((card) => (
                  <IssueCard key={card.issue} card={card} freeGpu={freeGpu} action={action} scope={scopeOf(board)} />
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
      <NewHypothesisDialog open={creating} onOpenChange={setCreating} scope={scopeOf(board)} subprojects={board?.subprojects ?? []} />
    </div>
  );
}

const ASSISTANTS = {
  setup: {
    rpc: "start_setup",
    label: "Setup",
    icon: "hypothesis/wrench",
    hint: "Start an agent that checks this repo with bb hypothesis doctor, runs init, and writes RESEARCH.md with you. It asks before deciding what you know better.",
  },
  quickstart: {
    rpc: "start_quickstart",
    label: "Quick Start",
    icon: "hypothesis/flask",
    hint: "Start an agent that reads this repo and proposes a few simple, cheap first hypotheses, then files the ones you pick. It sets the repo up first if needed.",
  },
} as const;

/** Start (or reopen) one of the project's assistant threads: Setup or Quick Start. */
function AssistantButton({ kind, scope, variant = "outline" }: { kind: keyof typeof ASSISTANTS; scope: Scope; variant?: "outline" | "default" }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [starting, setStarting] = useState(false);
  const assistant = ASSISTANTS[kind];
  return (
    <HintButton
      size="sm"
      variant={variant}
      disabled={starting}
      hint={assistant.hint}
      onClick={async () => {
        setStarting(true);
        try {
          const result = await rpc.call(assistant.rpc, scope);
          toast.success(result.message);
          navigate.toThread(result.threadId);
        } catch (error) {
          toast.error(error instanceof Error ? error.message : String(error));
        } finally {
          setStarting(false);
        }
      }}
    >
      <Icon name={assistant.icon} /> {starting ? "Starting…" : assistant.label}
    </HintButton>
  );
}

function BoardHeader() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [refreshing, setRefreshing] = useState(false);
  return (
    <div className="flex items-center gap-1">
      <HintButton size="sm" variant="ghost" hint="Open the bb Hypothesis documentation" onClick={() => navigate.openUrl(DOCS_URL)}>
        <Icon name="FileText" /> Docs
      </HintButton>
      <HintButton
        size="sm"
        variant="ghost"
        disabled={refreshing}
        hint="Re-read GitHub now"
        onClick={async () => {
          setRefreshing(true);
          await rpc.call("board", { refresh: true }).catch((error: unknown) => toast.error(String(error)));
          setRefreshing(false);
        }}
      >
        <Icon name="RotateCcw" className={cn(refreshing && "animate-spin")} /> Refresh
      </HintButton>
    </div>
  );
}

/** Issues waiting for a human: triage or verdict review. */
function useBoardBadge(): ExperimentalBadge | null {
  const { data } = useBoard();
  const waiting = data?.cards.filter((card) => card.column === "to-approve" || card.column === "review").length ?? 0;
  return waiting > 0 ? { count: waiting, label: `${waiting} waiting for you` } : null;
}

// ---------------------------------------------------------------------------
// Experiment threads.

function useExperiments(threadIds: string[]) {
  return experimental_useRpcKeyedQuery({
    contract: rpcContract,
    method: "experiments_by_thread",
    keys: threadIds,
    enabled: threadIds.length > 0,
  }).data as Record<string, ThreadExperiment | null> | undefined;
}

function HypothesisSection({ threadId }: ExperimentalThreadContextCardProps) {
  const navigate = useBbNavigate();
  const experiment = useExperiments([threadId])?.[threadId] ?? null;
  if (experiment === null) return null;
  const outcome = experiment.verdict ?? experiment.status;
  return (
    <>
      <ThreadContextCardRow
        icon="hypothesis/flask"
        label={`#${experiment.issue} ${experiment.title}`}
        title={experiment.url}
        trailing={<span className={VERDICT_STYLE[outcome]?.className}>{outcome}</span>}
        onClick={() => navigate.openUrl(experiment.commentUrl ?? experiment.url)}
      />
      <ThreadContextCardRow icon="Target" label={experiment.successBar} title={`Success bar (locked at claim). Metric: ${experiment.metric}`} />
      <ThreadContextCardRow
        icon="Timer"
        label={`${hours(experiment.usedHours)} of ${experiment.budgetHours}h used`}
        trailing={
          experiment.activeRuns > 0
            ? `${experiment.activeRuns} running${experiment.queuedRuns > 0 ? `, ${experiment.queuedRuns} queued` : ""}`
            : experiment.queuedRuns > 0
              ? `${experiment.queuedRuns} queued`
              : `${experiment.totalRuns} runs`
        }
      />
      {experiment.subproject ? <ThreadContextCardRow icon="hypothesis/folder" label={experiment.subproject} title="Sub-project" /> : null}
      {experiment.gpu !== null && experiment.status === "running" ? (
        <ThreadContextCardRow icon="hypothesis/chip" label={experiment.gpus.length > 1 ? `GPUs ${experiment.gpus.join(", ")}` : `GPU ${experiment.gpu}`} />
      ) : null}
      {experiment.environment && !experiment.environment.endsWith(": ready") ? <ThreadContextCardRow icon="Package" label={experiment.environment} /> : null}
      {experiment.pushedBranch ? <ThreadContextCardRow icon="GitBranch" label={experiment.pushedBranch} /> : null}
    </>
  );
}

type RowData = Record<string, ThreadExperiment | null> | undefined;

function useRowData({ threads }: ExperimentalThreadRowMetadataDataInput): RowData {
  const ids = threads.filter((thread) => thread.originPluginId === PLUGIN_ID).map((thread) => thread.id);
  return useExperiments(ids);
}

function ExperimentBadge({ thread, data }: ExperimentalThreadRowMetadataProps<RowData>) {
  const experiment = data?.[thread.id] ?? null;
  if (experiment === null) return null;
  const verdict = experiment.verdict ? VERDICT_STYLE[experiment.verdict] : null;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" title={`Issue #${experiment.issue}: ${experiment.verdict ?? experiment.status}`}>
      #{experiment.issue}
      {verdict ? <span className={verdict.className}>{verdict.glyph}</span> : <span className="tabular-nums">{hours(experiment.usedHours)}/{experiment.budgetHours}h</span>}
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "experiments",
    title: "Experiments",
    icon: "hypothesis/flask",
    path: "experiments",
    component: ExperimentsBoard,
    headerContent: BoardHeader,
    experimental_useBadge: useBoardBadge,
  });
  app.slots.experimental_threadContextCardSection({
    id: "hypothesis",
    title: "Hypothesis",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 0,
    component: HypothesisSection,
  });
  app.slots.experimental_threadRowMetadata<RowData>({
    id: "experiment",
    order: 20,
    useData: useRowData,
    component: ExperimentBadge,
  });
});

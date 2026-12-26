// The RPC contract between server.ts and app.tsx. Imported at runtime by the
// frontend bundle, so it must not import server-only code.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const COLUMNS = ["to-approve", "queued", "running", "review", "done"] as const;
export type Column = (typeof COLUMNS)[number];

export const cardSchema = z.object({
  issue: z.number(),
  title: z.string(),
  url: z.string(),
  author: z.string(),
  state: z.enum(["open", "closed"]),
  column: z.enum(COLUMNS),
  verdict: z.string().nullable(),
  closedBy: z.string().nullable(),
  /** The template's fields could not be read; the issue cannot be claimed as is. */
  specProblem: z.string().nullable(),
  successBar: z.string().nullable(),
  threadId: z.string().nullable(),
  gpu: z.number().nullable(),
  /** Every GPU the running experiment holds; `gpu` is the first. */
  gpus: z.array(z.number()).default([]),
  /** Machine the experiment runs on, when it is claimed. */
  machine: z.string().nullable().default(null),
  /** The issue's Sub-project field. */
  subproject: z.string().nullable().default(null),
  budgetHours: z.number().nullable(),
  usedHours: z.number().nullable(),
  activeRuns: z.number(),
  totalRuns: z.number(),
  commentUrl: z.string().nullable(),
});
export type Card = z.infer<typeof cardSchema>;

export const boardSchema = z.object({
  configured: z.boolean(),
  /** The project this board shows: the active research project. */
  projectId: z.string().nullable().default(null),
  repo: z.string().nullable(),
  error: z.string().nullable(),
  /** True while at least one connected machine is in auto mode. */
  autoClaim: z.boolean(),
  machines: z
    .array(z.object({ name: z.string(), mode: z.enum(["auto", "manual", "off"]), connected: z.boolean(), isDefault: z.boolean() }))
    .default([]),
  /** One entry per physical GPU; `machines` lists every machine that can reach it. */
  gpus: z.array(
    z.object({
      index: z.number(),
      name: z.string().nullable(),
      issue: z.number().nullable(),
      /** Set when another research project's experiment holds the card. */
      repo: z.string().nullable().default(null),
      machines: z.array(z.string()).default([]),
    }),
  ),
  cards: z.array(cardSchema),
  /** Sub-projects the New hypothesis form offers; empty when the repo has a single RESEARCH.md. */
  subprojects: z.array(z.string()).default([]),
  fetchedAt: z.number(),
});
export type Board = z.infer<typeof boardSchema>;

export const threadExperimentSchema = z.object({
  issue: z.number(),
  title: z.string(),
  url: z.string(),
  status: z.string(),
  verdict: z.string().nullable(),
  closedBy: z.string().nullable(),
  metric: z.string(),
  successBar: z.string(),
  budgetHours: z.number(),
  usedHours: z.number(),
  activeRuns: z.number(),
  totalRuns: z.number(),
  queuedRuns: z.number().default(0),
  gpu: z.number().nullable(),
  gpus: z.array(z.number()).default([]),
  subproject: z.string().nullable().default(null),
  environment: z.string().nullable(),
  commentUrl: z.string().nullable(),
  pushedBranch: z.string().nullable(),
});
export type ThreadExperiment = z.infer<typeof threadExperimentSchema>;

/** Actions name the project the board showed, so a switch made meanwhile cannot redirect them. */
const projectRef = { projectId: z.string().min(1).optional() };
const issueInput = z.object({ issue: z.number().int().positive(), ...projectRef }).strict();
const ok = z.object({ ok: z.literal(true), message: z.string() }).strict();
const assistantStarted = z.object({ ok: z.literal(true), message: z.string(), threadId: z.string(), reused: z.boolean() }).strict();

export const newHypothesisSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    hypothesis: z.string().trim().min(1).max(5_000),
    metric: z.string().trim().min(1).max(1_000),
    successBar: z.string().trim().min(1).max(3_000),
    baseline: z.string().trim().max(1_000).optional(),
    budgetHours: z.number().positive().max(1_000).optional(),
    /** Required when the repo has sub-projects. */
    subproject: z.string().trim().max(64).optional(),
    gpus: z.number().int().min(1).max(64).optional(),
    notes: z.string().trim().max(5_000).optional(),
    ...projectRef,
  })
  .strict();
export type NewHypothesis = z.infer<typeof newHypothesisSchema>;

export const projectsSchema = z.object({
  /** The project the board shows and the CLI defaults to. */
  active: z.string().nullable(),
  /** Research projects the plugin tracks: auto-claimed and monitored. */
  tracked: z.array(z.object({ id: z.string(), name: z.string() })),
  /** Other bb projects with a checkout, which can be added. */
  others: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type Projects = z.infer<typeof projectsSchema>;

const projectInput = z.object({ projectId: z.string().min(1) }).strict();

export const rpcContract = defineRpcContract({
  board: {
    input: z.object({ refresh: z.boolean().default(false) }).strict(),
    output: boardSchema,
    tags: () => ["board"],
  },
  experiments_by_thread: {
    input: z.object({ keys: z.array(z.string()).max(500) }).strict(),
    output: z.record(z.string(), threadExperimentSchema.nullable()),
    keyTags: (key: string) => [`thread:${key}`],
  },
  approve: { input: issueInput, output: ok },
  claim: { input: issueInput, output: ok },
  release: { input: issueInput.extend({ reason: z.string().trim().max(500).optional() }).strict(), output: ok },
  accept: { input: issueInput, output: ok },
  set_machine_mode: {
    input: z.object({ machine: z.string().min(1), mode: z.enum(["auto", "manual", "off"]) }).strict(),
    output: ok,
  },
  projects: { input: z.object({}).strict(), output: projectsSchema, tags: () => ["projects"] },
  select_project: { input: projectInput, output: ok },
  forget_project: { input: projectInput, output: ok },
  create_hypothesis: { input: newHypothesisSchema, output: z.object({ issue: z.number(), url: z.string() }).strict() },
  /** Start (or reopen) a thread whose agent sets the project up: doctor, init, RESEARCH.md. */
  start_setup: { input: z.object({ ...projectRef }).strict(), output: assistantStarted },
  /** Start (or reopen) a thread whose agent proposes simple first hypotheses and files the ones the user picks. */
  start_quickstart: { input: z.object({ ...projectRef }).strict(), output: assistantStarted },
});

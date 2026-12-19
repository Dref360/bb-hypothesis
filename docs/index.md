---
layout: home

hero:
  name: bb Hypothesis
  text: Pre-registered ML experiments, run by agents
  tagline: File a hypothesis as a GitHub issue. Approve it. A Claude Code agent tests it on your GPUs and posts a confirmed, refuted or inconclusive verdict back on the issue, within a budget it cannot overspend.
  image:
    src: /flask.svg
    alt: bb Hypothesis
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Why bb Hypothesis?
      link: /guide/why
    - theme: alt
      text: GitHub
      link: https://github.com/Dref360/bb-hypothesis

features:
  - icon: 🔒
    title: The success bar is locked
    details: The spec is snapshotted when the agent claims the issue. Moving the goalposts afterwards is flagged in the verdict, so "confirmed" means what you said it would mean.
  - icon: 🛡️
    title: Evaluation is protected
    details: List your eval code, metrics and data splits as protected in RESEARCH.md. A diff that touches them voids the result as eval-violation, no matter how good the numbers look.
  - icon: ⏱️
    title: Every issue has a budget
    details: The plugin launches every run itself, pinned to a GPU and tagged for Weights & Biases. It sums wall-clock time, warns the agent at 75% and 90%, and stops everything at 100%.
  - icon: 📋
    title: Every issue gets a verdict
    details: Confirmed, refuted or inconclusive, as a comment and a label. An agent that goes quiet or crashes is closed out as inconclusive. Negative results are recorded, not lost.
  - icon: 🖥️
    title: Your GPUs, pooled
    details: Any bb machine with a checkout of the research repo joins the pool. Put a machine in auto mode and approved issues start there by themselves while its GPUs are free.
  - icon: 🗂️
    title: GitHub is the registry
    details: No new database to adopt. The issue list is the hypothesis registry, the lock, and the ledger of what has already been tried, searchable with bb hypothesis ledger.
---

## The loop

```mermaid
sequenceDiagram
    actor R as Researcher
    participant I as GitHub issue
    actor H as Human triage
    participant P as bb Hypothesis
    participant A as Agent (Claude Code)

    R->>I: Files [H] issue<br/>(claim, metric, success bar)
    H->>I: Adds approved
    P->>I: Claims: in-progress, spec locked
    P->>A: Starts thread with a GPU + worktree
    loop Within budget
        A->>P: hypothesis_run
        P-->>A: Run finished (exit code, log tail)
    end
    A->>P: hypothesis_report (verdict)
    P->>I: Comment + run table,<br/>confirmed / refuted / inconclusive
    R->>I: Reviews and closes
```

You write the question and the bar. The plugin holds the agent to both, and the issue keeps the answer.

[Read how it works →](/guide/how-it-works)

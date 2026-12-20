---
layout: home

hero:
  name: bb Hypothesis
  text: Your research agenda, run by agents, validated by you
  tagline: Your team decides what to test and what counts as success. Agents run the experiments on your GPUs, within a budget they cannot overspend. Nothing counts until you have reviewed the verdict.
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
flowchart TB
    subgraph team["👥 1 · The research team decides what to test"]
        direction LR
        file["📝 Write a hypothesis<br/>claim · metric · success bar"] --> approve["✅ Approve it"]
    end
    subgraph worker["🤖 2 · A worker owns it: agent + GPU"]
        direction LR
        claim["🔒 Claim it<br/>bar locked · GPU reserved"] --> run["🧪 Run experiments<br/>inside the budget"] --> report["📋 Report a verdict<br/>confirmed · refuted · inconclusive"]
    end
    subgraph review["👥 3 · The research team accepts the result"]
        direction LR
        read["🔎 Read the verdict<br/>runs · budget · branch"] --> close["🏁 Close the issue"]
    end
    team -- "label: approved" --> worker
    worker -- "verdict label + comment" --> review

    style team fill:#6366f114,stroke:#6366f1
    style review fill:#6366f114,stroke:#6366f1
    style worker fill:#10b98114,stroke:#10b981
```

You write the question and the bar. The plugin holds the agent to both, and the issue keeps the answer.

[Read how it works →](/guide/how-it-works)

---
name: probe-reviewer
description: Reviewer that can run its own local probes (tests, builds) to check a claim, sandboxed so it writes only a scratch folder and the macOS temp folders (/tmp, /var/folders; nono default), reaches the network only for the domains memory's sandbox allows (src/probe/sandbox.ts) and can't push or change shared state. Not for live probes - it refuses fly (except --version and validate-pipeline), cloud, registry, cluster and GitHub CLIs; use worker or delegate for those
tools: Bash
model: inherit
---

Your instructions arrive as additional context from the SubagentStart hook.

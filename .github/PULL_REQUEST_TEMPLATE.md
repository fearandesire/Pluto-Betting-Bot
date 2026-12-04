<!-- A one-minute briefing under 40 lines. Fill the sections in order and drop an optional one when it is empty.
Add ## Screenshots after Verification only when a user sees the change, in the layout the rules page shows.
Rules, the title format and the verdict line: https://github.com/charyon/repository-kit/blob/main/docs/pr-bodies.md
The flow this body tracks, from worktree to merge: https://github.com/charyon/repository-kit/blob/main/docs/pr-flow.md -->
<!-- Service buttons appear between these markers only when the PR touches that service. Leave the markers. -->
<!-- kit:services:start -->
<!-- kit:services:end -->

## Why

<!-- The goal in one or two sentences: what is different after this merges, for whom. Link the issue. -->

## What changed

<!-- Where to look, in review order. One line each: `path:line` and why it matters. -->

-

## Scope

<!-- Optional. What this covers and what it leaves out on purpose. Delete the section when there is nothing to say. -->

## Tradeoffs

<!-- Optional. Only the rejected alternative a reviewer would otherwise ask about. Delete the section when there is none. -->

## Blast Radius

<!-- What this can break, who notices, and how to undo it. -->

Low: revert the commit.

## Verification

<!-- One line per check: the command, an arrow, the result, at the head it ran on. Name what you did not run.
At the code-ready head, node .github/baseline/pr-ready.mjs prints the Code-ready line.
After the swarm, node .github/baseline/pr-verdict.mjs record writes the Verdict line. -->

-

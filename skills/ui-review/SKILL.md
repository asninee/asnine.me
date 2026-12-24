---
name: ui-review
description: Review UI component boundaries, prop contracts, and shared patterns in this repository. Use for extraction, boundary, or consistency review; not for authoring UI.
---

# UI review

Read the `UI` section of `AGENTS.md`, then inspect the changed UI, its callers, and
existing patterns. Review read-only unless asked to change. Mechanical rules in
`scripts/ui-contract.mjs` run in `pnpm validate`; focus on judgment they cannot
encode.

Check only concrete, observable issues:

- A component takes on route, domain data, or effect ownership instead of props.
- Prop contract permits invalid combinations, fixes structure where variation is
  real, or lacks children/slots for genuine variation.
- Parent controls child internals, or child controls sibling placement.
- Styling alone was abstracted without a stable owner/contract; or duplicated
  patterns now change independently.
- Raw colors or arbitrary layout values bypass tokens; overrides signal wrong
  ownership.
- Extraction would alter semantics, heading order, labels, keyboard/focus
  behavior, or server/client boundaries.
- A shared primitive API or token change is hidden in a local feature change.

Report at most 5 findings, highest impact first. For each: `path:line`, issue,
why it matters, smallest fix, blast radius (local/shared). Verify against callers
and `pnpm validate`; state what you could not verify. If none, say "no material
findings."

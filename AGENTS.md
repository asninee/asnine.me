## Releases

When preparing, cutting, or updating a release, follow the repository release
skill at `skills/release/SKILL.md`.

## UI

- Shared UI primitives live in `src/components/*.astro`; pages and layouts compose
  them. Follow existing patterns: typed `Props`, `class` passthrough, slots, and
  row composition as in `Project.astro` / `Post.astro` (see `Link.astro` for typed
  props and class merging). Reuse or extend these before adding a component.
- Don't add atom/molecule folders. Keep changes local to the feature; content
  queries come from `src/lib/*` (existing async list components may await them).
  Keep new route/URL logic out of shared primitives.
- Style with semantic tokens from `src/styles/base.css` (`bg`, `pri`, `sec`,
  `bor`) and existing neutral utilities. Avoid new raw hex colors or arbitrary
  layout values; preserve existing non-token values when matching their visual
  output.
- Preserve native elements, landmarks, heading order, labels, keyboard/focus
  behavior, and `noopener noreferrer` on external links.
- Changing a shared component API or base token is a shared-contract change:
  call it out for human review.
- Verify with `pnpm validate` (includes deterministic UI checks in
  `scripts/ui-contract.mjs`, wired as the `.gates` command gate); for visual changes,
  check a preview/screenshot.
- For component-boundary or consistency review, use `skills/ui-review/SKILL.md`.

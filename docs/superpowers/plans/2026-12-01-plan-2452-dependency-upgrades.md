# Plan: allow prescribed dependency upgrades

Ticket: #2452. Size M.

## Outcome

A run with FLIGHT's dependency allowance can commit a prescribed upgrade in a manifest or an
override, with its matching lockfile update. A run without that allowance remains refused.

## Scope

- `packages/core/`: recognise exact prescribed direct-dependency and override upgrades, and their
  matching pnpm lockfile records.
- `apps/server/test/`: prove the commit tool accepts the approved manifest and lockfile change.
- `docs/runbook.md`: describe dependency allowances for additions and upgrades.

## Acceptance checks

- [ ] An approved existing dependency version change and lockfile update commits.
- [ ] An approved override version change is accepted only at the prescribed version.
- [ ] A package without an allowance is still refused.

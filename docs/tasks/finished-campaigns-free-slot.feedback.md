# fix/finished-campaigns-free-slot feedback
Status: DONE

## What I implemented
- An organisation's limit of 5 campaigns "in review, approved or live" (Product Spec §2.1) no longer counts published campaigns that have **ended on chain**: `FAILED`, `COMPLETED`, `REJECTED` in `chain.campaign`. `SUCCEEDED`, `PAYING`, `VOTING`, `NEEDS_REVIEW` and `FROZEN` still count (money still moving or waiting for a decision).
- Why: the testnet agents' fundraisers got "Your organisation already has 5 campaigns in review or running" on every run from 2026-12-14 to 2026-12-19 (runs 49411621708, 49690779833, 49839890928, 50044575229, 50284669446, 50478070286) although those campaigns had already failed at their deadline — so the crew made no new campaigns and no new fal.ai photos (David, 2026-12-19).

## Files changed
- apps/web/src/lib/campaigns/active-limit.ts — new: `endedOnChain(tx, orgId)` counts the org's DEPLOYED campaigns whose chain state is ended; runs in a savepoint; a missing `chain` view → 0 (limit stays as strict as before).
- apps/web/src/lib/campaigns/drafts.ts — `submitDraft` subtracts it.
- apps/web/src/lib/demo/create.ts — Admin → Demo free places use the same count.
- apps/web/src/__tests__/campaign-drafts.test.ts — new DB test with the fake chain views.
- docs/technical/04-web-app-and-auth.md, docs/technical/11-testnet-agents.md.

## Deviations from the task (and why)
- none (ad-hoc fix). Interpretation of "active" made by the CTO; prod behaviour changes the same way.

## New dependencies
- none

## How to verify
1. `DATABASE_URL=… pnpm --filter web exec vitest run src/__tests__/campaign-drafts.test.ts`
2. 10 passed.

## Test results
- `campaign-drafts.test.ts` + `demo*.test.ts`: Tests 31 passed (31).
- Deliberate break 1: `SUCCEEDED` added to ended states → "expected { status: 200 … } to deeply equal { status: 409 … }", 1 failed | 9 passed. Restored.
- Deliberate break 2: `endedOnChain` not subtracted in `submitDraft` → "expected 409 to be 200", 1 failed | 9 passed. Restored.
- `pnpm --filter web lint`, `typecheck`: clean.

## Open questions / risks
- Old crew campaigns with the drawn "TEST DOCUMENT" cover are already published; a cover cannot change after publishing, so they stay until they age out.

## Suggested commit message
fix(campaigns): campaigns that ended on chain no longer take an active slot

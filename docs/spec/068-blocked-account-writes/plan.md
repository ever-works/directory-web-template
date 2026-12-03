---
id: plan-068-blocked-account-writes
title: Plan 068 — Suspended and banned accounts cannot write content
sidebar_label: 068 Plan
---

# Plan — `068-blocked-account-writes`

> **Spec:** [`spec.md`](./spec.md) · **Tasks:** [`tasks.md`](./tasks.md)

## Approach

- One helper, `apps/web/lib/utils/blocked-account.ts`, holds the check, so the five routes cannot drift:
  - `blockedProfileResponse(profile)` returns the 403 `NextResponse` for a suspended or banned profile,
    else `null`. It reuses `isUserBlocked` and `getBlockReasonMessage` (R5).
  - `blockedAccountResponse(userId)` loads the client profile with `getClientProfileByUserId` and answers
    the same way. It returns `null` without a query when `getDatabaseUrl()` is unset (R3).
- The two comment routes reuse the client profile they already load (`blockedProfileResponse`). The three
  client item routes call `blockedAccountResponse(userId)` right after `requireClientAuth`, inside their
  existing `try`, so a failed lookup answers 500 and writes nothing (fail closed, R3).
- Order (R2): 401 first, then the block check, then any write. The rating route keeps its body validation
  first, so a malformed body still answers 400 there.
- `GET` and `DELETE` routes are unchanged (R4).

## Constitution Check

- **Plugin-first:** a guard on existing core API routes; no new surface, so no slot.
- **No new dependency, no removal:** met.
- **Security:** fails closed; the 403 body matches the existing comment, vote and report refusals.
- **Performance:** at most one indexed profile lookup per client item write; the comment routes add none.

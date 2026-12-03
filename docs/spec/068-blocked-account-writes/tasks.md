---
id: tasks-068-blocked-account-writes
title: Tasks 068 — Suspended and banned accounts cannot write content
sidebar_label: 068 Tasks
---

# Tasks — `068-blocked-account-writes`

> **Spec:** [`spec.md`](./spec.md) · **Plan:** [`plan.md`](./plan.md)

- [x] **T-001** `apps/web/lib/utils/blocked-account.ts`: `blockedProfileResponse` and `blockedAccountResponse`
  (no query without a database).
- [x] **T-002** `PUT /api/items/[slug]/comments/[commentId]` and `PATCH /api/items/[slug]/comments/rating/[commentId]`
  answer 403 for a suspended or banned author before `updateComment` / `updateCommentRatingForOwner`.
- [x] **T-003** `POST /api/client/items`, `PUT /api/client/items/[id]` and `POST /api/client/items/import`
  answer 403 before `createAsClient` / `updateAsClient` / `executeImport`; a failed lookup answers 500.
- [x] **T-004** `apps/web/lib/__tests__/blocked-account-writes.spec.ts` (unit, `test:unit`): 403 with the
  suspended and banned messages and no write, the write for an active account, 401 signed out, no profile
  and no database still write, a failing lookup answers 500 with no write, and a suspended author can still
  delete a comment.
- [x] **T-005** `client-item-writes-cache.spec.ts` stubs the helper, because CI sets a `DATABASE_URL` with no
  database behind it.
- [ ] **T-006** The writes listed in spec §5 (restore, profile and portfolio, favorites, follows, sponsor ads)
  and ending sessions on suspension or ban (Q-068a).

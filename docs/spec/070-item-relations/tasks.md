---
id: tasks-070-item-relations
title: Tasks 070 — Typed item relations and alternatives pages
sidebar_label: 070 Tasks
---

# Tasks — `070-item-relations`

> **Spec:** [`spec.md`](./spec.md) · **Plan:** [`plan.md`](./plan.md)

- [x] **T-001** `apps/web/lib/item-relations.ts`: `readItemRelations`, `normalizeRelationType` and
  `relationTargetSlug` (R1 to R4); `lib/__tests__/item-relations.spec.ts` covers them (AC-1).
- [x] **T-002** `apps/web/lib/item-relation-index.ts`: the directory index, the item-page sections and the
  published entries, both directions and case-insensitive slugs (AC-2).
- [x] **T-003** `/items.json` publishes resolved relations only on items that have some (R10, AC-3,
  `lib/__tests__/items-json-relations.spec.ts`).
- [x] **T-004** `itemRelations` strings in all 21 locales (R13).
- [x] **T-005** Item page cards streamed behind Suspense, the similar rail title, outside links with
  `nofollow` (R5, R6, AC-4).
- [x] **T-006** `/alternatives` and `/alternatives/<slug>` pages with JSON-LD, 404 when empty, and their
  sitemap entries (R7 to R9, AC-4).
- [x] **T-007** `ItemGitService` keeps `relations` on an edit, a review, a soft delete and a restore (R12,
  AC-5, `lib/services/__tests__/item-relations-admin-write.spec.ts`).
- [x] **T-008** e2e `apps/web-e2e/tests/public/item-relations.spec.ts`: 404 for an unknown or malformed key;
  cards when the data declares relations, no change when it does not (AC-6).

Not planned here (Q-070a, Q-070b): relations in the admin item form, the CSV and Excel columns, and an
alternatives section in `llms.txt` and the agent-access dataset.

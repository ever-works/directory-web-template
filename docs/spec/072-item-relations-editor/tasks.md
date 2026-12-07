---
id: tasks-072-item-relations-editor
title: 'Tasks 072: Editing item relations in the submit form and the admin item editor'
sidebar_label: 072 Tasks
---

# Tasks: `072-item-relations-editor`

> **Spec:** [`spec.md`](./spec.md) · **Plan:** [`plan.md`](./plan.md)

- [x] **T-001** `apps/web/lib/item-relations-edit.ts`: split, add check, list check and merge (R2, R4 to R6,
  AC-1, `lib/__tests__/item-relations-edit.spec.ts`).
- [x] **T-002** `ItemGitService.createItem` writes the relations of a new item (R7, AC-3).
- [x] **T-003** `POST /api/client/items` checks and stores relations (R5, R7, AC-2).
- [x] **T-004** `POST /api/admin/items` and `PUT /api/admin/items/{id}` check, merge and store relations (R5
  to R7, AC-2).
- [x] **T-005** `GET /api/items/relation-targets` and `useRelationTargetOptions` (R8, AC-2).
- [x] **T-006** `itemRelationsEditor` strings and the "Competitor of" label in all 21 locales (R10, AC-4).
- [x] **T-007** `ItemRelationsEditor`, `RelationItemPicker`, `RelationSummary` (R1 to R4, AC-4).
- [x] **T-008** Submit wizard: step 1 section, review step, request (R1, R7 to R9, AC-4).
- [x] **T-009** Admin item editor: classification step, kept and unreadable notices, review step (R1, R4, R6,
  R8, R9, AC-4).
- [x] **T-010** Review fixes: a value sent back as read, `null`, a stored entry sent twice (R5, AC-1); the
  admin editor sends only a changed list (R6, AC-4); the picker's Enter, Escape, input methods, list stacking
  and highlighted row, and the field marked invalid (R1, AC-4).
- [x] **T-011** Second review round: kept entries in the duplicate check, the refusal index, the item's
  own slugs on a rename and in the wizard (R2, R5, AC-1, AC-2); items sharing a name, an outside product
  kept while the list loads, the switch on right-to-left pages (R1, R3, AC-4).

Not planned here: the submitter's edit dialog, the export and import columns (Q-070a), custom types in the
editor.

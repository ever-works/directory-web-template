---
id: plan-072-item-relations-editor
title: 'Plan 072: Editing item relations in the submit form and the admin item editor'
sidebar_label: 072 Plan
---

# Plan: `072-item-relations-editor`

> **Spec:** [`spec.md`](./spec.md) · **Tasks:** [`tasks.md`](./tasks.md)

## Approach

- **Rules** (`apps/web/lib/item-relations-edit.ts`): pure functions shared by the routes and the editor.
  `splitStoredRelations` gives what an editor shows and what it keeps (R4); `checkRelationToAdd` checks one
  addition (R2); `checkEditedRelations` checks a sent list against the stored value and gives the value to
  write, or "unchanged" (R5, R6). They reuse the renderer's readers (`normalizeRelationType`,
  `readRelationText`, `readRelationUrl`, `relationTargetSlug`) so the editor and the item page agree.
- **Server** (`apps/web/lib/item-relations-server.ts`): `prepareEditedRelations` looks the published items
  up through `getCachedItems()` and throws `RelationEditRefusedError`, which the routes answer with 400.
- **Routes**: the client submit and the admin create pass the checked list to `ItemGitService.createItem`,
  which writes it only when it has entries. The admin update drops any `relations` from the body, then
  checks the sent list against the stored item and sets the merged value only when it changed.
- **Targets route** (`app/api/items/relation-targets/route.ts`): `toRelationTargetOptions` of the cached
  public list, `lang` checked like the listing route, ISR and `Cache-Control` like it.
- **UI** (`components/item-relations-editor/`): `ItemRelationsEditor` (list, add row, notices),
  `RelationItemPicker` (an inline combobox; the dropdown is positioned in the page so it scrolls with the
  admin modal), `RelationSummary` for the review steps, and the type labels shared by both. Fields use the
  submit form's field classes and the existing `SegmentedToggle`.
- **Submit wizard**: `RelationsFields` under the location fields of step 1; `submit-form-client` sends only
  what `splitStoredRelations` reads from the form, since a draft restored after sign-in can hold anything.
- **Admin editor**: `ClassificationData.relations`; the form starts from `splitStoredRelations(item.relations)`
  in create and edit mode and passes the kept count and the unreadable flag to the classification step.

## Constitution Check

- **Plugin-first:** no provider, no package; the editor writes the field spec 070 reads.
- **TypeScript everywhere / reuse before build:** the rules reuse the renderer's readers, the UI reuses the
  form field classes and the segmented toggle; no new dependency.
- **No removal without migration:** every route keeps its contract for a client that sends no `relations`,
  entries the editor cannot show are kept, and an unchanged list leaves the YAML as written.
- **Performance budget:** the submit wizard reuses data its page already loads; the admin picker reads one
  cached public list, slug and name only.
- **Test coverage:** unit tests for the rules, the routes (real modules, stubbed I/O), the git writes (real
  repository) and the wiring and strings.

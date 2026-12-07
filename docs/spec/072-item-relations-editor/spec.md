---
id: spec-072-item-relations-editor
title: 'Spec 072: Editing item relations in the submit form and the admin item editor'
sidebar_label: 072 Relations editor
---

# Feature spec: `072-item-relations-editor`

> **Status:** in-progress · **Builds on:** [spec 070](../070-item-relations/spec.md) · **Code:**
> `apps/web/lib/item-relations-edit.ts`, `apps/web/lib/item-relations-server.ts`,
> `apps/web/components/item-relations-editor/**`, `apps/web/app/api/items/relation-targets/route.ts`,
> `apps/web/app/api/client/items/route.ts`, `apps/web/app/api/admin/items/route.ts`,
> `apps/web/app/api/admin/items/[id]/route.ts`

## 1. Summary

Spec 070 reads an item's `relations` from its YAML and shows them, but nobody could add one without
editing the data repository by hand. This spec adds a relations editor to the submit wizard (step 1, under
the location fields) and to the admin item editor (classification step). A relation is a type ("Alternative
to", "Integrates with" and the five others) and a target: another item of the directory, picked by name, or
a product outside the directory, by name and an optional website.

The API routes check what an editor sends with the rules the item page applies, so what an editor saves is
what the page shows. Entries the editor cannot show (a custom type, an extra key) stay in the YAML as
written, and an unchanged list leaves the stored value untouched, spelling included.

## 2. Motivation

- A submitter knows what their product replaces and what it plugs into. The submit form is the place to
  say it, instead of a pull request on the data repository.
- An admin reviewing or curating an item should be able to fix or add a relation without leaving the admin.
- Spec 070 lets people and the platform's generator write relations by hand. An editor must never lose
  what they wrote.

## 3. Requirements

- **R1. Editor.** The editor lists the item's relations (type, target name, the website's host for an
  outside product) with a remove button named after the target, then an add row: a type select with the
  seven known types, a target switch ("In this directory" or "Another product"), a search-as-you-type
  picker of the directory's published items or a name (at most 200 characters) and website field, and an
  "Add relation" button. Enter in the add row adds the relation and never submits the surrounding form;
  in the picker, Enter first picks the highlighted item, then adds it, and Escape closes the list without
  closing the admin dialog around it. Enter that confirms an input method candidate does neither. The
  picker finds an item by name or slug, and items that share a name show their slug next to it.
- **R2. Checked as it is added.** Each addition is checked with the rules the routes apply (R5): a picked
  item is stored by the slug the directory spells it with, a website must be `http:` or `https:`, the item
  cannot point at itself, the same type and target cannot be listed twice, nor repeat a kept entry (R4)
  (a name whose slug is an item's slug counts as that item), and the list holds at most 20 entries. A
  refusal says what to do next. In the admin editor the item itself is its stored slug and the slug being
  typed. In the submit wizard it is the slug of the typed name, unless a published item already has that
  slug: the server then gives the submission a numbered slug, so that item stays pickable.
- **R3. States.** While the item list loads, the picker shows a loading line. When it fails to load, or
  when no other item is published, the editor says so and only offers "Another product". A name or
  website typed there stays in place when the item list loads later.
- **R4. What the editor shows.** From a stored list, the editor shows the entries it can write back: a
  known type in any letter case and either `item` or `name` with an optional valid `url`, and no other key.
  It shows them as the item page reads them (`Alternative To` as "Alternative to", extra spaces dropped),
  and a changed list writes them in that form. Every
  other entry is kept and counted ("Other relations kept as written in the data file: 2"). A stored value
  that is not a list is shown as a notice and cannot be changed.
- **R5. Server check.** `POST /api/client/items`, `POST /api/admin/items` and `PUT /api/admin/items/{id}`
  accept an optional `relations` list. Each entry must be `{ type, item }` or `{ type, name, url? }` with a
  known type; a new `item` must be a published item; the item itself (on an update, its stored slug and
  the slug the same save renames it to), duplicates (a kept entry included) and a list that grows past 20
  entries are refused. A refusal answers 400 with `relations[i]: <reason>` before anything is written, `i`
  being the entry's place in the list sent.
  Entries already stored are accepted unchanged, so a relation to an item that was unpublished since can be
  kept or removed; each stored copy covers one entry, so a stored relation sent twice is a duplicate.
  `null` reads as an empty list. The stored value sent back as read changes nothing, and a kept entry sent
  back with the list is written once, after the edited entries.
- **R6. Merge on update.** On an admin update, the list sent replaces the entries the editor showed, and
  the kept entries (R4) follow it unchanged. When the list sent is the one the editor showed, the stored
  value is left exactly as written (spelling included). An update that sends no `relations` never changes
  them, and a `relations` value in the body is never passed to the repository unchecked. The admin editor
  sends `relations` on an edit only when the list changed, so a save made from the copy loaded with the
  list never drops relations written to the data file since.
- **R7. Create.** A submission or an admin create with relations writes them to the new item's YAML; one
  without writes no `relations` key, as before.
- **R8. Picker data.** The submit wizard reuses the published items its page already loads. The admin
  editor reads `GET /api/items/relation-targets?lang=`, which lists the published items by name with their
  slug and name only (public data, cached like the listing route).
- **R9. Review steps.** Both review steps list the relations about to be saved.
- **R10. Strings.** Every string is in the new `itemRelationsEditor` namespace of all 21 locales, and
  "Competitor of" joins the type labels in `itemRelations`.

## 4. Out of scope

- The submitter's own edit dialog (`PUT /api/client/items/{id}`): it does not send `relations`, so an edit
  there keeps them as written.
- The CSV and Excel export and import columns (Q-070a).
- Custom relation types: they stay readable from the YAML (spec 070 R2) and are kept by the editor (R4),
  but the editor only adds the seven known types.

## 5. Acceptance

- **AC-1.** The rules split a stored list, merge an edited one, refuse what the renderer would drop and
  only write entries the renderer reads back the same; they leave a value sent back as read unchanged,
  read `null` as no relations, refuse a stored entry sent twice or a new one that repeats a kept entry,
  and point a refusal at the entry's place in the list sent (`lib/__tests__/item-relations-edit.spec.ts`).
- **AC-2.** The three routes store checked relations, answer 400 before writing for an unpublished item,
  the item itself (the slug a save renames it to included) or a bad website, keep an unchanged list as
  written, keep the other entries on an update,
  and the targets route lists slug and name only (`lib/__tests__/item-relations-editor-routes.spec.ts`).
- **AC-3.** A created item keeps the relations sent, and an edit writes the merged list or removes the key
  for an empty one (`lib/services/__tests__/item-relations-admin-write.spec.ts`, a real git repository).
- **AC-4.** Both forms show the editor, send the edited list (the admin editor only when it changed), show
  it on their review step, never submit on Enter, open the picker's list over the step navigation, keep the
  admin dialog open when Escape closes the list, tell apart items that share a name, keep an outside
  product being typed, place the switch indicator by logical side, and every string exists in all 21 locales
  (`lib/__tests__/item-relations-editor-wiring.spec.ts`).

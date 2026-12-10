---
id: spec-070-item-relations
title: Spec 070 — Typed item relations and alternatives pages
sidebar_label: 070 Item relations
---

# Feature spec — `070-item-relations`

> **Status:** in-progress · **Code:** `apps/web/lib/item-relations.ts`, `apps/web/lib/item-relation-index.ts`,
> `apps/web/lib/item-relation-link.ts`, `apps/web/lib/item-relations-server.ts`, `apps/web/components/item-detail/item-relations.tsx`,
> `apps/web/app/[locale]/alternatives/**`, `apps/web/app/items.json/route.ts`, `apps/web/app/sitemap.ts`

## 1. Summary

An item's YAML may carry an optional `relations` list that says how the item relates to another product:
an alternative to it, an open-source alternative to it, a competitor, an integration, what it is built on,
what it forks, what it replaces. The target is another item of the same directory (by slug) or a product
outside the directory (by name, with an optional website).

The item page shows one card per relation type in its sidebar. Every product that has at least one
alternative gets an `/alternatives/<slug>` page listing the directory's items that are alternatives to it,
and `/alternatives` lists those pages. A directory whose items carry no `relations`, which is every
directory before this change, renders exactly as before: no card, no new page (both answer 404), no new
sitemap entry and no new key in `/items.json`.

## 2. Motivation

- A visitor who lands on one product wants the others that do the same job. Today the item page only shows
  "similar" items picked by category and tags, which cannot say "this is a free replacement for that paid
  product" or "this plugs into that one".
- "Alternatives to X" is how people search for software. A directory that already knows which of its items
  replace X can answer that search with a page of its own.
- The data repositories are written by the platform's generator and by people. A plain, optional list in
  the item YAML lets both write relations without a schema migration.

## 3. Data format

```yaml
relations:
    - type: open_source_alternative_to
      name: Acme Chat
      url: https://acme-chat.example.com
    - type: integrates_with
      item: taskmill
    - type: fork_of
      item: relaybox
```

- **R1.** `relations` is optional. Each entry has a `type` and a target: `item` (the slug of an item of this
  directory) or `name` (a product outside the directory) with an optional `url` (http or https only).
- **R2.** Known types: `alternative_to`, `open_source_alternative_to`, `competitor_of`, `integrates_with`,
  `built_on`, `fork_of`, `replaces`. A type is read case-insensitively and spaces or hyphens become `_`
  (`Open Source Alternative To` is `open_source_alternative_to`). Any other type made of `a-z`, `0-9` and
  `_` is kept and shown under "Related"; anything else drops the entry.
- **R3.** Fallbacks: an `item` that is not a public item of the directory (a draft, a deleted item, a typo)
  falls back to `name` when the entry has one, and the entry is dropped otherwise. A `name` whose slug is a
  public item's slug points at that item. A `url` is kept only with `name`. Texts are trimmed, whitespace
  collapsed; a text longer than 200 characters is ignored (not cut), so its entry is skipped when no other
  target remains.
- **R4.** An entry that points at the item itself is skipped, and so is a second entry with the same type
  and target.

## 4. Requirements

- **R5. Item page cards.** The item page sidebar shows one card per relation type, streamed behind its own
  Suspense boundary like the similar items so the first paint never waits for it, in a fixed order:
  alternatives to this item (from the other items' entries), alternative to, open-source alternative to,
  competitors, integrates with, built on, built on this item, fork of, forks of this item, replaces,
  replaced by, related. A card lists at most 12 links. An item of the directory links to its page; a
  product with an alternatives page links to it; an outside product with a `url` links to its website with
  `rel="nofollow noopener noreferrer"`. The alternatives card links to the full `/alternatives/<slug>` page.
  When the item lists alternatives, the "similar items" rail drops "to {name}" from its title, so the page
  does not say "alternatives" twice for two different lists.
- **R6. Both directions.** `competitor_of` and `integrates_with` show on both items. `built_on`, `fork_of`
  and `replaces` show the reverse card on the target ("Built on {name}", "Forks of {name}", "Replaced by").
  An `alternative_to` or `open_source_alternative_to` entry makes the item an alternative to the target and
  the target an alternative to the item when the target is an item of the directory.
- **R7. Alternatives page.** `/alternatives/<slug>` lists the directory's items that are alternatives to
  the product whose key is `<slug>`: the target item's slug, or the slug of an outside product's name
  (NFKD, accents dropped, lowercase, runs of anything but `a-z0-9` become `-`); a name whose key would be
  longer than 251 characters gets no page. Featured items first, then
  by name. When the page lists both open-source and other alternatives, each kind gets its own heading. The
  header links to the target item's page, or to the outside product's website (`nofollow`). The page
  publishes `CollectionPage` and `BreadcrumbList` JSON-LD and answers 404 (with `noindex`) when nothing is
  listed. A key that is not a possible slug answers 404 without reading the content.
- **R8. Alternatives index.** `/alternatives` lists every product with at least one alternative, most
  alternatives first, and answers 404 when there is none. It is rendered per request and never prerendered
  at build: the content is cloned at run time, and a copy built before the data had relations is a 404 that
  the page cache (memory only, spec 061) reads back from disk each time its entry is evicted, so the index
  404'd for part of the requests hours after the data gained relations (timetrack.ever.works, 2026-12-10).
  `/alternatives/<key>` has no key at build, so it is rendered on demand only and then cached.
- **R9. Sitemap.** The index and each alternatives page are in the sitemap only when they exist.
- **R10. Open data.** `/items.json` adds `relations` to an item only when it has at least one, each entry
  resolved as in R3: `{ type, item }` or `{ type, name, url? }`. An item without relations keeps the exact
  key set it had before.
- **R11. Public items only.** Relations are read from the public item list the listing pages read
  (`getCachedItems()`), so a card, a page or the JSON never names a draft, pending or deleted item.
- **R12. Admin writes keep it.** `ItemGitService` reads an item through a fixed field list and writes that
  list back on an edit, a review, a soft delete or a restore, so `relations` is in that list (readers and
  `writeItemFile`), written back as it was read. An item without relations gets no `relations` key.
- **R13. Strings.** Every heading and label is in the `itemRelations` namespace of all 21 locales.

## 5. Out of scope

- Editing relations in the admin item form (the YAML is the source; the platform's generator fills it).
- The CSV / Excel export and import columns (Q-070a).
- An alternatives section in `llms.txt` and the agent-access dataset (`lib/agent-access`), whose item shape
  is a published contract (spec 062). Q-070b.
- The minimal template, which ships the same format in its own repository.

## 6. Acceptance

- **AC-1.** The reader keeps known and well-formed custom types, normalizes their spelling, applies the
  fallbacks of R3 and skips self and duplicate entries (`lib/__tests__/item-relations.spec.ts`).
- **AC-2.** The index gives each item its cards in both directions and each target its alternatives in
  order (`lib/__tests__/item-relations.spec.ts`).
- **AC-3.** `/items.json` publishes resolved relations and leaves an item without relations unchanged
  (`lib/__tests__/items-json-relations.spec.ts`).
- **AC-4.** The item page loads the cards on the server, outside links carry `nofollow`, the alternatives
  pages answer 404 when empty, publish their JSON-LD and are in the sitemap only when they exist, neither is
  prerendered at build (R8), and every string exists in all 21 locales
  (`lib/__tests__/item-relations-wiring.spec.ts`).
- **AC-5.** An admin edit or review of an item with relations keeps them in the YAML
  (`lib/services/__tests__/item-relations-admin-write.spec.ts`, a real git repository in a temp folder).
- **AC-6.** A directory whose items have no `relations` shows no change on any page, and
  `/alternatives` answers 404 there (e2e `apps/web-e2e/tests/public/item-relations.spec.ts`).

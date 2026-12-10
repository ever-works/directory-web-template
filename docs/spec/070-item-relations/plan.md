---
id: plan-070-item-relations
title: Plan 070 — Typed item relations and alternatives pages
sidebar_label: 070 Plan
---

# Plan — `070-item-relations`

> **Spec:** [`spec.md`](./spec.md) · **Tasks:** [`tasks.md`](./tasks.md)

## Approach

- **Reader** (`apps/web/lib/item-relations.ts`): `readItemRelations(value)` turns whatever the YAML holds into
  clean entries (R1 to R4): type normalized, texts collapsed, `url` kept only when http or https, anything
  unusable skipped. `relationTargetSlug(name)` gives an outside product its page key, empty when the name has
  no `a-z0-9` or when the key would be longer than an `/alternatives/<slug>` URL accepts. Pure, no I/O.
- **Index** (`apps/web/lib/item-relation-index.ts`): `buildRelationIndex(items)` resolves every item's
  entries against the public item list once (slugs matched case-insensitively), keeps the incoming side per
  target item and one alternatives bucket per page key. `itemRelationSections(index, slug)` gives the item
  page its cards in the R5 order; `publishedRelations` gives `/items.json` its resolved entries. A `WeakMap`
  keyed on the item array builds the index once per cached item list.
- **Server** (`apps/web/lib/item-relations-server.ts`): reads `getCachedItems({ lang })`, the same public list
  the listing pages read (R11). The item-page read never throws: a failed read gives no cards.
- **Item page**: `page.tsx` starts `getItemRelationSections(slug, locale)` without awaiting it and passes the
  promise to `ItemDetail`, which unwraps it with `use()` behind its own `Suspense`, like the similar items.
  The similar rail reads the same promise to drop "to {name}" when an alternatives card is shown.
- **Pages**: `app/[locale]/alternatives/page.tsx` and `[slug]/page.tsx`. `[slug]` is ISR every 10 minutes
  like the item pages, with no key prerendered; the index is dynamic (rendered per request), because a route
  without a segment of its own is prerendered for the locale layout's `en` and its build-time copy outlives
  the data (R8). The key is checked with `isAlternativesKey` before any content read; an empty page answers
  404 with `noindex`. The `[slug]` page lists the items with the shared item card; both pages publish their JSON-LD
  through `generateCollectionSchema` and `generateBreadcrumbSchema`.
- **Sitemap and open data**: `app/sitemap.ts` adds the index and one entry per target through the existing
  `recordEntries` helper; `/items.json` adds `relations` only to an item that has some (R10).
- **Admin writes** (`ItemGitService`): `relations` joins the fixed field list of the three readers and
  `writeItemFile` writes it back as read (R12).

## Constitution Check

- **Plugin-first:** reads the item YAML the content layer already loads and renders through existing page
  slots; no new provider, no new package.
- **TypeScript everywhere / reuse before build:** shared item card, JSON-LD helpers, sitemap helper and slug
  rules are reused; no new dependency.
- **No removal without migration:** `relations` is optional; a directory without it renders exactly as
  before and `/alternatives` answers 404 there (AC-6). Nothing is removed or renamed.
- **Performance budget:** the index is built once per cached item list; the item page streams the cards
  behind Suspense, so the first paint does not wait for the catalogue read; `/alternatives/<key>` is ISR.
  **Deviation:** the `/alternatives` index renders per request (R8), which Article V's "public listing pages
  must be statically renderable" does not allow; the item list it reads is cached, the rendered page is
  not. Recorded as Q-070c, default "keep it per request" until it can be cached without a build-time copy.
- **Test coverage:** unit tests for the reader, the index, `/items.json`, the wiring and the admin writes
  (real git repository), plus an e2e spec that adapts to the data repository.

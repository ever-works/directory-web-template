---
id: spec-067-multi-word-item-search
title: Spec 067 — Multi-word item search
sidebar_label: 067 Multi-word search
---

# Feature spec — `067-multi-word-item-search`

> **Status:** shipped · **Plan:** none (one function) · **Tasks:** none

## 1. Summary

`filterItems()` in `apps/web/lib/utils.ts` is the one search the public site uses (listing, discover,
category and tag pages, collections, `GET /api/items/listing`). Its search-text step now lives in
`apps/web/lib/utils/item-search.ts`: every word of the text must be found, in any order, in the item's
name, description, category names or tag names, ignoring case and accents. The card grid's client filter
(`filterBySearch` in `apps/web/components/shared-card/utils/filter-utils.ts`), which runs again on items a
page already filtered (the collection page), uses the same matcher.

## 2. Motivation

The old check was `name.includes(text) || description.includes(text)`. So:

- `timer projects` found nothing unless those two words stood side by side in one field.
- A tag or category name found nothing (`open source` did not find an item tagged "Open Source").
- `cafe` did not find "Café", and `CAFÉ` did not find "cafe".

## 3. Requirements

- **R1.** The text is split into words on whitespace only. `c++`, `node.js` and `ci/cd` stay one word,
  so punctuation does not widen the result.
- **R2.** Words are compared lowercase with accents removed, on both sides.
- **R3.** An item matches when every word is a substring of at least one of: name, description, a
  category id or name, a tag id or name.
- **R4.** Bounds: only the first 200 characters are read, and only the first 8 distinct words count.
- **R5.** A text with no word matches every item (as an empty search did).
- **R6.** Any text that matched before still matches: a run found in the name or description has all of
  its words in that field.
- **R7.** Missing or malformed `description`, `category` and `tags` never throw.
- **R8.** Every public item search uses this matcher: `filterItems` and the card grid's `filterBySearch`.
  A second filter with another rule would hide items the first one found.

## 4. Tests

- Unit: `apps/web/lib/utils/__tests__/item-search.spec.ts`.
- Playwright: `apps/web-e2e/tests/public/multi-word-item-search.spec.ts` (listing API and discover page,
  on the CI content fixture).

## 5. Out of scope

- Ranking by relevance: results keep the order the page already gave them.
- Fuzzy or typo-tolerant matching, and matching inside the item's markdown.

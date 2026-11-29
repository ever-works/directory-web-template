---
id: spec-064-item-price
title: Spec 064 — Optional item price
sidebar_label: 064 Item price
---

# Feature spec — `064-item-price`

> **Status:** in-progress (PR #1233) · **Code:** `apps/web/lib/item-price.ts`, `apps/web/lib/content.ts`
> (`ItemData.price`), `apps/web/components/item.tsx`, `apps/web/components/item-detail/item-detail.tsx`

## 1. Summary

An item's YAML may carry an optional `price`: display text, written as its seller writes it (`"$24.00"`,
`"From €9 a month"`, `"Price on request"`). The item card shows it next to the item's name and the item
page shows it under the title. An item without a `price`, which is every item of every directory before
this change, renders exactly as before.

## 2. Motivation

- Ever Works generates **product catalogs** ("store" Works) on this template: every item is a product with
  a price. The template had no price field (`ItemData` has none, the card and the page render none, the
  Product JSON-LD publishes no `Offer`), so the generator wrote the price as text at the end of each
  description, where it is cut by the card's three-line clamp and reads as part of the prose.
- Any directory of things that cost money (tools with a paid plan, courses, hardware) has the same need.

## 3. Requirements

- **R1.** `price` is optional, on the item YAML only. No configuration, no feature flag, no new
  translation: the value is shown as written.
- **R2.** Only a string or a finite number is a price (an unquoted `price: 24` parses as a number).
  Whitespace is collapsed and an empty value is no price. A value longer than 40 characters is cut with an
  ellipsis, so a wrong field cannot stretch a card (`itemPriceText`).
- **R3.** Card: the price sits at the end of the top row (the inline end, so after the name in a
  right-to-left locale too), at the name's size, truncated to at most 45% of the row with the whole text
  (whitespace collapsed, not cut: `itemPriceFullText`) in its `title`. It adds no row, so the grid layout's fixed card height is unchanged.
- **R4.** Item page: the price sits between the title and the description, whole (`itemPriceFullText`, no
  40-character cut: the page has room) and wrapping inside its column, so a long value without spaces cannot
  overflow a narrow screen.
- **R5.** Without a `price`, the card and the page render the same markup as before (both render the
  price behind a check).
- **R7.** The admin's writes keep it: `ItemGitService` reads an item through a fixed field list and writes
  that list back on an edit, a review, a soft delete or a restore, so `price` is in that list (readers and
  `writeItemFile`). An item without a price gets no `price` key.
- **R6.** No `Offer` in the Product JSON-LD: the text has no separate amount or currency, and spec 062
  forbids invented offers. See Q-064a.

## 4. Out of scope

- A checkout, a cart or a "Buy" action (the `action: 'buy'` CTA stays as it is).
- Sorting or filtering by price.
- Structured price data (amount, currency) and its `Offer` (Q-064a).
- The agent-access dataset (`lib/agent-access`), whose item shape is a published contract (spec 062).
- The CSV / Excel export and import columns: an export and re-import drops `price`, as it drops `promo_code`
  (Q-064b).

## 5. Acceptance

- **AC-1.** `itemPriceText` returns the trimmed text for a string, the number as text for a finite number,
  and `null` for a missing, empty or non-text value; a long value is cut to 40 characters with an ellipsis.
- **AC-2.** The card reads the price only through `itemPriceText` (its `title` through `itemPriceFullText`),
  the page through `itemPriceFullText`, and both render it only when it is not `null` (source guards in `lib/__tests__/item-price.spec.ts`).
- **AC-3.** A directory whose items have no `price` shows no change on any page.
- **AC-4.** An admin edit or review of a priced item keeps its `price` in the YAML
  (`lib/services/__tests__/item-price-admin-write.spec.ts`, a real git repository in a temp folder).

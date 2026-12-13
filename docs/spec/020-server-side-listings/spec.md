---
id: spec-020-server-side-listings
title: 'Spec 020 — Server-Side Listing Slice + URL-Driven Filter / Sort / Pagination'
sidebar_label: '020 Server Listings'
---

# Feature spec — `020-server-side-listings`

> **Status:** Shipped (in increments via PRs #777, #780, #783, #786, #792, #798).
>
> **Owner:** Template maintainers.
>
> **Constitution articles invoked:** III (Spec Before Code — retro), IV
> (Documentation First-Class), V (Performance Budget), IX (Test
> Coverage Bar).
>
> **Depends on:**
> [Spec 005 — Internationalisation](../005-internationalisation/spec.md),
> [Spec 018 — Performance Budget](../018-performance-budget/spec.md),
> [Spec 019 — CDN-Cacheable i18n](../019-cdn-cacheable-i18n/spec.md).
>
> **Companion docs:**
> [`docs/performance/server-side-listings.md`](../../performance/cdn-cacheability.md)
> (root cause + measurement notes).

## 1. Summary

Before this spec, the `/` → `/<locale>/discover/<page>` listing
shipped **the entire catalogue** (~992 items on `demo.ever.works`) as
serialized RSC payload to the browser, then did **filter + sort +
paginate client-side**. Symptoms in production:

- `_next/data/...` initial RSC payload was ~3.7 MB. LCP on
  `demo.ever.works` measured > 5 s on a cold 4G connection.
- Filter / sort / pagination operated on the full in-memory array; the
  URL did not reflect the active filter state, so users could not
  bookmark or share a filtered view.
- Once Spec 019 disqualified the `Set-Cookie`-tainted middleware
  response from the CDN, this 3.7 MB body hit the origin on every
  request — TTFB ballooned and Vercel function CPU peaked.

Spec 020 inverts the model:

1. **Server-side slice.** The SSR route filters, sorts, and slices the
   catalogue down to a single page (`PER_PAGE = 12`) before
   serialising. The browser receives ~50 KB of HTML instead of 3.7 MB.
2. **URL is the source of truth.** Every filter dimension — `?q=`,
   `?tags=`, `?categories=`, `?sort=`, the page (a path segment,
   `/discover/<n>`, `/tags/<id>/<n>`; `?page=<n>` on `/categories/<id>`) —
   round-trips through the URL via `useFilterURLSync` (writes) and
   `FilterURLParser` (reads). Bookmarkable, shareable, deep-linkable.
3. **JSON peer route.** The new `GET /api/items/listing` mirrors the
   SSR slice so the new server-paginated infinite-scroll mode can
   fetch successive pages without re-rendering the whole document.
4. **Modifier-key category select.** Plain click = single-select
   (replace selection); Ctrl / Cmd / Shift + click = multi-select.

## 2. Motivation

- **Article V (Performance Budget).** Sub-2.5 s LCP requires a body
  small enough that the CDN can serve it from edge cache. 3.7 MB of
  serialised items also violates the JS bundle budget the spec
  derives.
- **User-visible UX.** Users repeatedly reported "I can't share my
  filtered view" and "page 2 link doesn't show up". Both are
  consequences of state living only in the React tree.
- **Cache-aware infinite scroll.** With Spec 019 making the response
  cacheable, the next bottleneck is the body size on a cache miss.
  Server-side slicing keeps misses cheap.

## 3. Scope

### 3.1 In scope

- SSR filter / sort / slice in `apps/web/app/[locale]/(listing)/discover/[page]/page.tsx`.
- Shared `lib/listing-server.ts` exposing `sortItems(items, sort)`
  and `parseCsv(value)` so the SSR route and the JSON peer agree on
  output for the same query.
- `GET /api/items/listing` returning `{ items, total, page, perPage }`.
- `useFilterURLSync` writes `?tags=`, `?categories=`, `?q=`, `?sort=`,
  and location params via debounced `router.replace`.
- The listing's default sort is the site's `homepage.default_sort`
  (popularity unless the site sets another): a URL without `sort=` shows
  it, on the server (`discover/[page]`, `/api/items/listing`) and in the
  filter state, and no URL write carries it (`buildFilterSearch`).
- `FilterURLParser` reads the same params on mount + on URL change
  and pushes them into `FilterContext`.
- URL-driven pagination via `usePaginationLogic.serverPagination` mode
  (`router.push(listingPageHref(basePath, search, page, pageStyle))`,
  `lib/utils/listing-page-href.ts`): `<basePath>/<n>` on the routes with a
  page segment (discover, `/tags/<id>/<n>`), `?page=<n>` on
  `/categories/<id>`, which has none (`pageStyle="query"`; page 1 without
  `page`). The page's other query parameters stay. The hook navigates
  with the locale-aware router (`@/i18n/navigation`), which adds the
  visitor's locale prefix: `basePath` carries none.
- Server-paginated infinite scroll via `useServerInfiniteLoading`
  fetching pages from `/api/items/listing`. The request is the page's
  own query string plus, on `/categories/<id>` and `/tags/<id>/<n>`,
  the category (`category=`) or tag (`tag=`) the path names: one id
  each, read whole, on top of the comma-separated filters
  (`buildListingPageUrl`, `lib/utils/listing-page-url.ts`).
- Tag-strip hard cap (`TAG_STRIP_HARD_CAP = 30`) to prevent the
  855-tag DOM bloat we observed pre-cap.
- `slugify`-aware category-selection state so URL ⇄ context
  comparisons survive mixed-case category IDs (e.g. "Practices").
- Modifier-key category select (Gmail-labels UX): plain click =
  single-select, Ctrl / Cmd / Shift = multi-select.

### 3.2 Out of scope (this spec)

- Locale detection / banner — see Spec 019.
- Search input rendering / UX — only the URL round-trip.
- Background indexing (e.g. typesense) — sort/filter still iterate
  in-process; acceptable at ~1k items, revisit at 10k.
- Sponsored / featured item ranking — orthogonal to this filter
  pipeline.

## 4. Implementation summary (post-facto)

| PR    | Surface                                                        | What it shipped                                                                                              |
| ----- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| #777  | `discover/[page]/page.tsx`, `useFilterURLSync`                 | Server-side filter / sort / slice; URL writes for `?tags=`, `?categories=`, `?q=`.                            |
| #780  | `filters/components/tags/tags-section.tsx`                     | `TAG_STRIP_HARD_CAP = 30` (env-overridable via `NEXT_PUBLIC_TAG_STRIP_CAP`).                                  |
| #783  | `usePaginationLogic`, `useServerInfiniteLoading`, `/api/items/listing` | URL-driven numbered pagination; infinite scroll fetches successive pages from the JSON peer; modifier-key category select. |
| #786  | `shared-card/index.tsx`                                        | Header "Showing X of Y" reads `props.total` (catalogue) and `items.length` (page slice) correctly.            |
| #792  | `categories-list.tsx`, `categories-section.tsx`, `active-filters.tsx` | `slugify`-aware category-selection compare so the URL round-trip ("Practices" → "practices") doesn't break `isActive` or chip lookup. |
| #798  | `useFilterURLSync`, `useFilterState`, `FilterURLParser`        | `?sort=` URL sync (was a bare `useState` no-op); locale-aware card click handlers; `LocaleCookieRedirect` `sessionStorage` loop guard. |
| #1270 | `/api/items/listing`, `getCachedItems` (`lib/content.ts`)      | `?lang=` outside `LOCALES` reads `DEFAULT_LOCALE`, so unknown values add no cache entries of their own (T-3050). |
| #1317 | `useFilterURLSync`, `FilterURLParser`, `lib/utils/filter-url-writes.ts` | A newer filter edit wins over an older debounced URL write: a clear made while `?q=` loads is written, and the stale URL is not copied back into the search box. |
| #1321 | `buildFilterSearch`, `useFilterURLSync`, `useFilterState`, `FilterURLParser`, `discover/[page]/page.tsx`, `/api/items/listing`, `categories/[category]/page.tsx`, `tags/[...tag]/page.tsx` | The site's `homepage.default_sort` is left out of every URL write (it was left out only when it was popularity), and the server sorts by it when `sort=` is absent. Category and tag pages use the shared `sortItems` of `lib/listing-server.ts` instead of their own copies, which ignored `date-desc` / `date-asc`. |
| #1322 | `shared-card/index.tsx`, `lib/utils/listing-page-url.ts`, `/api/items/listing`, `globals-client.tsx`, `home-two-layout.tsx`, `shared-card/utils/sort-utils.ts` | Infinite scroll on `/categories/<id>` and `/tags/<id>/<n>` asks `/api/items/listing` for the path's category (`category=`) or tag (`tag=`), one id each, read whole. The request carried only the page's query string, so scrolling appended pages of the whole catalogue. `/tags/<id>`, which ships the whole catalogue and filters it in the browser, pages through the tag's items (`listingGridTotal`): it showed them all above a bar of the catalogue's 275 pages and fetched more in infinite mode. The grid's name and popularity sorts, which now run there, read a numeric name as text. |
| #1326 | `lib/utils/listing-page-href.ts`, `usePaginationLogic`, `shared-card/index.tsx`, `categories/[category]/page.tsx`, `listing.tsx`, `globals-client.tsx`, `home-two-layout.tsx` | The numbered bar of `/categories/<id>` opens `?page=<n>` (page 1: the plain URL), keeping `q` / `sort` / `tags`. It built `/categories/<id>/<n>`, which has no route: every page number answered 404, on HOME_ONE and HOME_TWO. The category route also hands the grid its canonical path (`/categories/<encoded id>`), not the spelling the request used. The bar navigates with the locale-aware router, so `/fr/...` listings (discover and tags too) page within French. |

## 5. Trade-offs and rejected options

- **Rejected: keep client-side pagination, just compress the RSC
  payload.** Brotli wouldn't help — the bottleneck was deserialisation
  + render of 992 React component trees, not transfer bytes.
- **Rejected: subdomain-per-locale.** Disjoint from this spec's
  filter / sort concern; would also have to re-solve Spec 019.
- **Rejected: client-only sort dropdown that doesn't update URL.**
  Considered for "default popularity is so common nobody bookmarks
  it" — but the user explicitly asked for bookmarkable filtered URLs
  and the implementation cost is trivial once we wire `setSortBy`
  through `syncFilterURL`.
- **Accepted with caveat: tag-strip hard cap of 30.** Some forks may
  want all tags in the DOM for SEO. Cap is env-overridable via
  `NEXT_PUBLIC_TAG_STRIP_CAP`, and the "+N more" popover (client-only,
  portal-rendered) still surfaces every tag once expanded.

## 6. Acceptance criteria

- [x] `/discover/<n>` returns ≤ 100 KB HTML body for a 1k-item
  catalogue.
- [x] Active filter state survives a refresh and is shareable via URL.
- [x] Page 2 of `/discover` shows items disjoint from page 1.
- [x] `GET /api/items/listing?page=N&sort=…&tags=…&categories=…&q=…`
  returns the same slice as the SSR route for the same query.
- [x] Sort changes mutate the URL (`?sort=name-asc` etc.) and are
  honoured on direct GET.
- [x] Plain click on a filter-mode category replaces the selection;
  Ctrl/Cmd/Shift+click adds.
- [x] Visual `aria-pressed` state of category buttons stays in sync
  with the URL through mixed-case IDs.
- [x] `GET /api/items/listing?lang=` passes a locale to the content
  layer only when it is in `LOCALES`, and reads `DEFAULT_LOCALE`
  otherwise, so `?lang=a1`, `?lang=a2`, ... add no cache entries of
  their own; `getCachedItems` maps an unknown `lang` the same way for
  every other caller (T-3050).
- [x] A filter edit made while an older URL write is still loading
  wins: typing "test", waiting for `?q=test` to go out, then clearing
  the box before it lands leaves the box empty and the URL without
  `?q=`. Every edit records the query string it wants before the
  300 ms debounce; a write goes out when an older one is still loading
  even if the address bar already shows the new URL (it showed `/`
  while `?q=test` loaded, so the clear used to write nothing); and
  `FilterURLParser` does not copy one of the provider's own writes
  that a newer edit replaced back into the filter state. A URL the
  provider did not write (link, back/forward, typed URL, first visit)
  is still copied in; back/forward forgets the writes still on their
  way (the router drops them), and a URL that a followed link points to
  exactly counts as the user's, so a link click cancelled by a button
  inside the link (item card chips) changes nothing. A write that never shows up
  (the router drops a navigation a newer one overtook) is forgotten
  after 30 s. This holds when the write lands before the clear's own
  debounce fires, too: `/` is served by the cached listing
  (`discover/1/cached`, Spec 061) and `/?q=…` by `discover/1`, so the
  listing remounts there, and the write tracker and the write waiting
  for its debounce therefore belong to the window, not to the listing.
  A waiting write is dropped when the page path changed or the user
  followed a link or went back/forward after the edit, and leaving the
  listing for another path abandons the writes still on their way, so
  coming back to `/?tags=x` from a tag card on `/tags` (`router.push`)
  is not refused as stale.
- [x] The listing's default sort is the site's `homepage.default_sort`,
  not always popularity. No URL write carries it: with `name-asc` as the
  default, typing a search wrote `/?q=time&sort=name-asc` and clearing it
  left `/?sort=name-asc`, which `next.config.ts` sends to the dynamic
  route instead of the cached twin of `/` (Spec 061); now they write
  `/?q=time` and `/`. Any other sort stays in the URL, popularity
  included (`?sort=popularity` on such a site). A URL that loses `sort=`
  restores the configured default, whichever it is. The SSR routes
  (discover, category, tag) and `/api/items/listing` sort by the default
  when `sort=` is absent, so a
  URL without it shows the same items as `?sort=<default>` did. Before,
  the server kept the content order there while the sort control showed
  the default (the browser does not re-sort a server-sliced page), so
  `/` itself was not in the configured order. Sites whose default is
  popularity see no change: the server's popularity order is the content
  order.
- [x] Infinite scroll on a category page (`/categories/<id>`) and on a
  paged tag page (`/tags/<id>/<n>`) appends that listing's next page:
  the items the route's own next page lists (`?page=2`, `/tags/<id>/3`),
  in the same order. These routes name their category or tag in the
  path, which the page's query string does not carry, so the request
  used to list the whole catalogue: on a production build of develop
  (2026-12-12) the 12 items appended on `/categories/project-management`
  were catalogue page 2, none of them in the category, and `/tags/gtd/2`
  appended catalogue page 3. `buildListingPageUrl` sends the path's
  category as `category=` or its tag as `tag=`, which the API reads as
  one id each, on top of its other filters. They are not added to the
  comma-separated `categories=` / `tags=`: an item that names a category
  or tag the YAML does not list keeps that name as the id, and a name
  such as `Time, Money` would be split in two. The request keeps the
  page's `q`, `sort`, `tags` or `categories`, drops the one the route
  never read (`/categories/<id>` reads no `categories=`,
  `/tags/<id>/<n>` no `tags=`), any `category=` / `tag=` of its own (no
  route reads them from the query) and `lang` (the hook appends the
  listing's locale). The API filters with the same `filterItems` and
  `sortItems` as the category route; the tag route's `fetchByTag`
  matches tag ids the same way (case-insensitive) for items whose `tags`
  is a list.
- [x] `/tags/<id>` (one segment) ships the whole catalogue and the
  browser narrows it to the tag; the grid pages through what that filter
  left. It was handed the catalogue's count, so it took the tag's items
  for page 1 of the catalogue: all of them (40 on `/tags/gtd`) above a
  275-page bar, and in infinite mode more pages fetched from
  `/api/items/listing` (catalogue items on develop, the tag's own again,
  as duplicates, once the request named the tag). `listingGridTotal`
  keeps the server's total only when the server sliced the listing
  (its total is more than the items it shipped), else the count the
  browser filter left; both listing layouts use it. The grid now sorts
  such a listing itself, so its name sort and the name tie-break of
  its popularity sort read a numeric YAML name (`name: 1984`) as text
  instead of throwing (`itemNameText`), and
  HOME_TWO turns that sort off while the location filter orders by
  distance, as HOME_ONE does. A category change sends the grid's own
  pagination back to page 1, as a search, tag or sort change does: on
  page 3, picking a category with 8 of the tag's items showed an empty
  grid with no controls to go back.
- [x] The numbered pagination bar of a category page opens that
  category's pages. `/categories/<id>` reads its page from `?page=<n>`,
  as its canonical and its JSON-LD name it from page 2 on, and has no
  page segment, but the bar built `<basePath>/<n>` as on `/discover/<n>`
  and `/tags/<id>/<n>`: on a production build of develop (2026-12-13),
  page 2 on `/categories/project-management` (64 items, 6 pages) opened
  `/categories/project-management/2`, a 404, on HOME_ONE and HOME_TWO.
  The category route passes `pageStyle="query"` to `<Listing>`, which
  reaches the grid through both layouts, and the bar builds
  `/categories/<id>?page=<n>` (`listingPageHref`): `q`, `sort` and
  `tags` stay (repeated keys too), the old `page` gives way, and page 1
  is the plain `/categories/<id>`, which `next.config.ts` sends to the
  cached twin. The route hands the grid its canonical path,
  `/categories/<encodeURIComponent(id)>`, so a request spelled
  `/categories/<name>` pages to the same URLs the canonical names.
  A `/categories/<id>/<n>` route or rewrite was not added: it would be a
  second URL for every page, under a canonical that names the other one.
  The bar keeps the visitor's locale: `usePaginationLogic` used
  `next/navigation`'s router with a `basePath` that has no locale, so
  page 2 of `/fr/categories/<id>` opened the default locale's
  `/categories/<id>?page=2` and page 2 of `/fr/discover/1` the English
  `/discover/2` (every server-sliced listing). It now uses the
  locale-aware `useRouter` of `@/i18n/navigation`, which prefixes the
  current locale as the routing's `localePrefix` asks (review: Greptile).

## 7. Test plan

End-to-end specs landed in `apps/web-e2e/tests/public/`:

- `listing-pagination-spec020.spec.ts` — page-2 disjointness, "All
  Tags" count regression sentinel, JSON API shape.
- `listing-api-filters.spec.ts` — 12 tests on the JSON peer: envelope
  shape, cache headers, invalid input safety, sort behaviour, CSV
  parsing (tags/categories OR semantics), page disjointness,
  non-GET methods, locale forwarding, SSR/API agreement.
- `listing-url-state.spec.ts` — search / sort / page / locale prefix
  all survive reload; combined `?q=&sort=&page=` round-trip.
- `listing-flow-comprehensive.spec.ts` — combined search → sort →
  paginate → click flow.
- `listing-infinite-scroll.spec.ts` — toggle to infinite via
  `localStorage`, scroll triggers `/api/items/listing?page=2` fetch,
  items append, URL doesn't advance.
- `listing-infinite-scroll-taxonomy.spec.ts` — in infinite mode,
  scrolling a category with two pages and `/tags/<id>/2` of a tag with
  three sends `category=<id>` / `tag=<id>`, every item returned is in
  that category or has that tag, and the appended slugs equal the grid of
  `/categories/<id>?page=2` / `/tags/<id>/3`; scrolling `/tags/<id>` of a
  tag with 13 to 60 items shows each of them once and sends no listing
  request; in standard mode `/tags/<id>` shows 12 cards above a bar
  whose last page is the tag's. All four failed on develop's build.
- `listing-category-page-links.spec.ts` — on HOME_ONE and HOME_TWO in
  standard mode, clicking page numbers on a category with three pages
  opens `?page=2`, `?page=3` and back to the plain URL, and on
  `?sort=name-asc` opens `?sort=name-asc&page=2` and back; each page's
  grid lists the slugs of `/api/items/listing?category=<id>&page=<n>`
  in order. All four failed on develop's build (`/categories/<id>/2`).
  On `/fr/categories/<id>` page 2 opens `/fr/categories/<id>?page=2` and
  page 1 the plain French URL, and on `/fr/discover/1` page 2 opens
  `/fr/discover/2`, with the French API's slugs and `<html lang="fr">`;
  both failed on the first version of #1326 (`/categories/<id>?page=2`,
  `/discover/2`).
- `categories-modifier-select.spec.ts` — plain click vs Ctrl/Shift
  multi-select UX contract.
- `sort-url-sync.spec.ts` — direct URL, refresh, page-2 + sort combo,
  SSR/API agreement, dropdown click writes `?sort=`, clearing back to
  default removes the param. "picking the site's default sort drops
  ?sort=, and any other sort keeps it" and "a filter edit and its clear
  leave the site's default sort out of the URL" read the default from
  the sort trigger on the plain listing, so they hold for any
  `homepage.default_sort`; the e2e content's is popularity, and both
  failed on the code before #1321 with `default_sort: name-asc`.
- `locale-redirect-loop-guard.spec.ts` — tag/category card click
  ≤ 2 navigations; `NEXT_LOCALE` cookie pairing redirects at most
  once.
- `search.spec.ts` — "clearing the search while its ?q= update is
  still loading keeps the box empty" holds the `?q=test` RSC request
  until the clear's debounce has fired, so the race above happens on
  every run (it failed on the code before #1317 with the stage error,
  `Expected: ""`, `Received: "test"`). "a ?q= update that lands before
  the clear is written does not come back" pauses the page clock just
  before the clear and lets the prefetched `?q=test` answer land, which
  remounts the listing before the clear is written (it failed 3/3 on
  the first version of #1317, whose tracker lived in the listing).

Unit tests: `apps/web/lib/utils/__tests__/filter-url-writes.spec.ts`
(`buildFilterSearch`, the write tracker's ordering rules, the
per-window tracker and its listeners, and wiring checks that the hook
records each edit before the debounce, keeps no per-mount tracker or
timer, and that `FilterURLParser` asks the tracker before copying a URL
into state). The same file covers `listingDefaultSort` and
`buildFilterSearch` with a default other than popularity, and checks that
the filter state, the parser and both server sorts use that one default.
`apps/web/lib/__tests__/listing-taxonomy-scroll.spec.ts` covers
`buildListingPageUrl` and sends the URLs it builds for
`/categories/<id>` and `/tags/<id>/<n>` (with and without `q` / `sort` /
`tags` / `categories`, and ids holding a comma) to the real
`/api/items/listing` route over a fixture, checking each page against
slugs worked out from the fixture's indexes. It also covers
`listingGridTotal`, and wiring checks cover the grid and both listing
layouts.
`apps/web/lib/__tests__/category-page-links.spec.ts` covers
`listingPageHref` in both styles (filters kept, `page` replaced or
dropped for page 1), checks that every page of a 6-page bar opens the
page the category route reads (`paginateMeta(sp.page ?? 1)`) on a URL
the cached twin serves and that equals the page's canonical, and wiring
checks that the category route passes `pageStyle="query"` and its
canonical path, that `pageStyle` reaches the grid in both layouts, and
that the hook builds its URL with `listingPageHref` and navigates with
the router of `@/i18n/navigation`.

Validated end-to-end against `demo.ever.works` after the final
cascade — see [`log.md`](../../log.md) entries for 2026-05-10 and
2026-05-11.

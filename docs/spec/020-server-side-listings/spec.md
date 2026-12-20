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
  own query string plus, on `/categories/<id>`, `/tags/<id>` and
  `/tags/<id>/<n>`, the category (`category=`) or tag (`tag=`) the path
  names: one id each, read whole, on top of the comma-separated filters
  (`buildListingPageUrl`, `lib/utils/listing-page-url.ts`).
- `/tags/<id>` ships page 1 of the tag, built like `/tags/<id>/<n>`
  builds its pages (`tagListingPage`, `lib/tag-listing-page.ts`), and
  reads `q`, `sort` and `categories` from its query string. The plain
  URL is served by a cached twin (`tags/[tag]/cached`, Spec 061), and
  a filter edit on a tag's listing writes its URL without the path's
  own tag; a tag selection other than that tag opens the main listing
  with it (`filterEditTarget`, `lib/utils/filter-url-writes.ts`).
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
| #1324 | `tags/[tag]/page.tsx`, `tags/[tag]/cached/page.tsx`, `tags/[tag]/layout.tsx`, `lib/tag-listing-page.ts`, `(listing)/tags/[...tag]/page.tsx`, `next.config.ts`, `proxy.ts`, `useFilterURLSync`, `lib/utils/filter-url-writes.ts`, `FilterURLParser` | `/tags/<id>` ships page 1 of the tag instead of the whole catalogue (`/tags/gtd`: 610 KB of HTML instead of 3.1 MB). It reads `q`, `sort` and `categories`, a cached twin serves the plain URL, and a layout keeps the filter state across the switch. A filter edit on a tag's listing (`/tags/<id>`, `/tags/<id>/<n>`) writes the URL without the path's tag, so the sort control, the search box and the category filter go through the server there; on `/tags/<id>/<n>` the sort control used to change its label only. A tag selection other than the path's tag opens the main listing with it (`/?tags=gtd,free`). |
| #1326 | `lib/utils/listing-page-href.ts`, `usePaginationLogic`, `shared-card/index.tsx`, `categories/[category]/page.tsx`, `listing.tsx`, `globals-client.tsx`, `home-two-layout.tsx` | The numbered bar of `/categories/<id>` opens `?page=<n>` (page 1: the plain URL), keeping `q` / `sort` / `tags`. It built `/categories/<id>/<n>`, which has no route: every page number answered 404, on HOME_ONE and HOME_TWO. The category route also hands the grid its canonical path (`/categories/<encoded id>`), not the spelling the request used. The bar navigates with the locale-aware router, so `/fr/...` listings (discover and tags too) page within French. |
| #1327 | `categories/[category]/page.tsx`, `categories/[category]/layout.tsx`, `categories/[category]/cached/[page]/page.tsx`, `lib/category-listing-page.ts`, `next.config.ts`, `proxy.ts`, `useFilterURLSync`, `useFilterState`, `lib/utils/filter-url-writes.ts`, `FilterURLParser` | A filter edit on `/categories/<id>` (search, sort, tags) writes the URL without the path's category (`/categories/<id>?tags=open-source`), so the server filters, the numbered bar counts the filtered pages and infinite scroll appends them; the browser narrowed only the 12 items the page shipped. Another category selection opens the main listing with it, and an edit on `?page=<n>` opens page 1. The cached twin moves to `categories/[category]/cached/[page]`, under a layout that keeps the filter state across the switch to the dynamic route, and a query key given twice no longer answers HTTP 500. |
| #1339 | `useServerInfiniteLoading`, `shared-card/index.tsx` | Infinite scroll keeps the pages a visitor loaded when the engagement counts or the featured items arrive late. Both give the first page's items new objects, and the hook started over on every new `initialItems` array: with the popularity sort the grid went 12, 24, 30 items and back to 12, and a next page still on its way was dropped. It now starts over when the first page's slugs, the page number, the total, the language or the filters (`filterKey`: the query, category and tag the server listed the items for) change. |
| #1340 | `useServerInfiniteLoading`, `useItemEngagement`, `shared-card/index.tsx`, `globals-client.tsx`, `home-two-layout.tsx` | Cards loaded by infinite scroll show their views, votes and comments. The listing asked for the counts of the first page's items only, so every later card showed 0. Each loaded page now shows at once and asks `/api/items/engagement` for its own items (`loadEngagement`), under the rule of the first page: only with the popularity sort, and not while sorting by distance. |
| #1341 | `globals-client.tsx`, `useServerInfiniteLoading`, `shared-card/index.tsx`, `home-two-layout.tsx` | The cards show their views, votes and comments in every sort order, and while sorting by distance. The listing asked `/api/items/engagement` for them with the popularity sort only (#651), so in any other order every card showed 0. It now asks for each page it shows, which costs those orders one request per page, as the default order already made. The `loadEngagement` switch of #1340 is gone. The featured items are still asked for with the popularity sort only. |
| #1342 | `collection-detail.tsx`, `alternatives-grid.tsx`, `items-carousel.tsx`, `favorites-client.tsx` | The item cards outside the listing show their views, votes and comments too: on collection and alternatives pages, in the similar items of an item page and in the three lists of the favorites page. None of them asked `/api/items/engagement`, so every card there showed 0. The browser sorts a collection and the favorites, so their popularity order now follows the counts instead of the guess made without them. The similar items' request waits until the rail is within 200px of the screen. The popular items shown to a visitor with no favorites come from the whole catalogue: each page asks for its own 12, and their order does not follow the counts. |
| #1343 | `lib/popularity.ts`, `lib/popularity.server.ts`, `lib/listing-server.ts`, `engagement.queries.ts`, `shared-card/utils/sort-utils.ts`, the listing pages, `/api/items/listing`, `/api/items/popularity-scores`, `favorites/page.tsx` | "Popularity" follows what people do. The server's listings put featured items first and the rest by date, whatever their views and votes; the browser's grids had a points formula of their own. Both now use one rule: featured items first, then every item by its place by date and its place by activity, added up ([Popularity Order](../../features/popularity-order.md)). The activity is made of views (against the site's average), votes, favorites and comments, fades by half in 180 days, and is read for the whole site once an hour. Without a database or any activity the order is the date order, as before. A collection and the favorites use the same rule with the counts on their cards. |
| #1345 | `lib/popularity.server.ts`, `featured-item.queries.ts`, `lib/cache-invalidation.ts`, `/api/admin/featured-items`, `favorites/page.tsx`, `collections/[slug]/page.tsx` | Items an admin features lead the "Popularity" order. Only `featured: true` in an item's file did; the `featured_items` table reached the browser alone, which put a badge on the first six if they were on the page. The server now marks them before it sorts, every listing and the cached home page follow at the next visit after a change, and an item goes back when its end date passes, up to ten minutes later on a cached page. Moving an item up or down in the panel erased that date, which would now keep it first for good: it stays. |
| #1346 | `useServerInfiniteLoading`, `shared-card-pagination.tsx`, `lib/popularity.ts`, `favorites/page.tsx` | Two findings of the review of #1344. The load marker asks for a page when it comes into view, so after a page whose items were all shown already it stayed in view and nothing loaded until the visitor scrolled away and back. It now has the next page's number as its key: the new marker reports at once whether it is in view. The favorites page sent the activity of every item ever viewed or voted for to the browser, hidden and deleted ones included; it sends that of the items it lists (`activityOfItems`). |
| #1348 | `lib/popularity.ts`, `lib/utils/featured-items.ts`, `featured-item.queries.ts`, `/api/featured-items`, `/api/admin/featured-items`, `admin/featured-items/page.tsx` | The admin's "Display Order" decides which featured item comes first, the lowest number first. It did not count in the "Popularity" order, and the rest disagreed: the panel's up arrow lowers the number, while the panel's list and `/api/featured-items` put the highest first, so the up arrow moved an item down. All now follow the arrows. Items that share a number (a new one starts at 0) are ranked by date and activity, and those only a file features come after the admin's. A site that numbered its items with the highest first has to turn the numbers around. |
| #1349 | `lib/popularity.server.ts` | Pages and `/api/items/listing` follow one popularity order. Each had an activity of its own, read up to an hour apart: the build gives pages and route handlers a copy of the module each, so the answer kept in the process was not shared, and Next.js makes the cache key from the code, which the minifier renames differently in the two copies. A page made anew still got the older one, so page 1 and the pages scrolled to could disagree for up to an hour, again and again. The answer is now kept on `globalThis` and the cache entries have a key that does not depend on the code. |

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
  popularity see no change: the server's popularity order was the content
  order (until #1343).
- [x] The popularity order shows featured items first, then new items and
  the most active ones, mixed, so both reach the first page on quiet and
  on busy sites; it is the date order when there is no activity or no
  database. Page 1, the pages infinite scroll appends and the grids sorted
  in the browser order by the same rule (#1343), and the first two by the
  same activity (#1349).
- [x] An item an admin features comes first in the popularity order, as
  one with `featured: true` in its file does, from the next visit on and
  until the admin removes it or its end date passes (a cached page can
  follow that date up to ten minutes late); moving it up or down in the
  panel keeps the date (#1345).
- [x] The items an admin features follow their "Display Order", the lowest
  number first, in the popularity order, in `/api/featured-items` and in
  the panel's own list. In the popularity order, those that share a number
  keep the popularity rule among themselves, and those only a file features
  come after them; the other two list the last featured first (#1348).
- [x] Infinite scroll shows each item once when the order changes between
  the first page, which can come from the page cache, and the next ones,
  and it shows the item that moved up in its place (#1343). After a page
  that added no card, or too few to move the load marker out of view, it
  loads the next one without another scroll (#1346).
- [x] The favorites page sends the browser the activity of the items it
  lists, not of hidden or deleted ones (#1346).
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
- [x] (Superseded by the next criterion: `/tags/<id>` no longer ships
  the whole catalogue.) `/tags/<id>` (one segment) ships the whole
  catalogue and the browser narrows it to the tag; the grid pages
  through what that filter left. It was handed the catalogue's count, so it took the tag's items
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
- [x] On the HOME_TWO layout a listing the server slices pages by the
  server's page size, whatever page size the visitor chose. HOME_TWO
  hands the grid the visitor's `itemsPerPage` (kept in localStorage,
  which the server and its cached pages never see), while discover,
  `/categories/<id>`, `/tags/<id>/<n>` and `/api/items/listing` slice
  pages of `PER_PAGE` (12). The grid counted the pages and asked for the
  next one in the visitor's size: on a production build of develop
  (2026-12-13) with 24 per page, the bar of
  `/categories/project-management` (64 items) ended at page 3 of 6 and
  `/` at page 138 of 275, and infinite scroll stopped after 36 of the
  category's items and loaded nothing on `/tags/gtd/2`; with 6 per page
  the bars ran on to pages 11, 549 and 7, past the server's last page,
  onto empty pages. `listingGridPerPage` gives the grid `PER_PAGE` when
  the server sliced the listing (its total is more than the items it
  shipped), for the bar, the next-page requests and the header's range
  alike, and the visitor's size only for a listing the browser holds
  whole (a collection page, a listing of one page; `/tags/<id>` too until
  the item below sliced it on the server). The server does not page
  by the visitor's size: the size lives in the browser, and the cached
  listing pages (Spec 061) are the same for everyone. HOME_ONE's listing
  passes no size and is unchanged. A collection page ships every item
  and the browser filters them, and both of its layouts handed the grid
  the collection's count; with the grid now paging what it takes for a
  server slice by `PER_PAGE`, 13 of 20 matches showed a 2-page bar at 24
  per page and, in infinite mode, appended catalogue page 2 from
  `/api/items/listing`. Both collection layouts now pass
  `listingGridTotal`, so a filtered collection pages through its matches
  in the visitor's size (review: CodeRabbit).
- [x] `/tags/<id>` ships page 1 of the tag, not the catalogue. It shipped
  every item (3,294 on the demo content) for the browser to narrow to
  the tag: on a production build of develop (2026-12-13) `/tags/gtd`
  was 3.1 MB of HTML (601 KB gzipped) for its 40 items, against
  605 KB for `/tags/gtd/1`. It now filters, sorts and slices on the
  server as `/tags/<id>/<n>` does (`tagListingPage`), so page 1 of
  `/tags/<id>` is `/tags/<id>/1`: 610 KB (110 KB gzipped). Lighthouse
  (median of 3, same machine) moved desktop TTI from 3.2 s to 2.6 s and
  total blocking time from 1,243 ms to 481 ms; mobile TTI from 15.9 s
  to 12.8 s and LCP from 4.5 s to 2.1 s. Its tag matches items as
  `/api/items/listing`'s `tag=` does (`filterItems`), so infinite scroll
  goes on with the tag's page 2 (`tag=<id>`) and shows each item once;
  page links go to `/tags/<id>/<n>`. Title, description, canonical and
  `x-nextjs-cache: HIT` of the plain URL are unchanged: the route now
  reads `q`, `sort` and `categories`, so the plain URL is rewritten to
  its cached twin `tags/[tag]/cached` (Spec 061; `proxy.ts` answers it
  with 404 when requested directly), and `tags/[tag]/layout.tsx` holds
  the filter state across the switch between the two, as discover's
  layout does. The listing's search, sort and category filter used to
  run in the browser over the catalogue and never touched the URL; on a
  sliced page they have to reach the server, so a filter edit on a
  tag's listing (`/tags/<id>`, `/tags/<id>/<n>`) writes the URL as `/`
  does, less the path's own tag (`filterEditTarget`: picking
  Name Z-A writes `/tags/gtd?sort=name-desc`), and `FilterURLParser`
  keeps the path's tag when the query names categories. A tag
  selection other than the path's tag (a second tag picked in the
  tag bar, the tag's own chip removed, Clear all) asks for items the
  page does not ship, so it opens the main listing with that selection
  (`/?tags=gtd,free`, the locale's `/` for none), as a tag card on
  `/tags` does; on develop the browser narrowed the catalogue instead.
  An edit on a later page (`/tags/gtd/3`) opens the tag's first page
  with it (`/tags/gtd?q=…`): the server slices the page the path names,
  so page 3 of a search with 8 matches would be empty. The edit does
  not move when the URL already shows its filters by value
  (`shownFilterSearch`: key order, other keys and the default sort do
  not count, and the URL is read as `FilterURLParser` reads it, the
  search trimmed, categories slugified and an unknown sort ignored), as
  when the parser copies `/tags/gtd/2?sort=x&q=%20y%20` into the state. The move is a write
  the tracker keeps behind newer edits, so a search cleared while its
  first page loads stays cleared; moving between pages of one tag does
  not count as leaving the listing (`sameTagListing`), which would drop
  that clear. The push that opens the main listing is recorded the same
  way (`claimLeave`), and an edit made while it loads skips its
  debounce (`leaving()`), so deselecting the second tag then stays on
  the tag's page even when the main listing would land within 300 ms. Page links encode the tag id on both routes
  (`/tags/a%2Fb/2`), as `tagPath()` does. A path naming the tag by its
  display name (`/tags/Open%20Source/2`) selects the id the route
  resolved (`pathTag`), not the name, which matched none of the items
  the page shipped. Infinite scroll drops a page that answers after the
  filters changed (a generation counter), instead of appending the old
  filter's items to the new list.
  On HOME_TWO the grid now pages `/tags/<id>` by the server's
  `PER_PAGE`, as on `/tags/<id>/<n>` (`listingGridPerPage`, above),
  not by the visitor's size.
  On
  `/tags/<id>/<n>` the URL sync wrote nothing, so the sort control
  changed its label and not the order (on develop too). Category pages
  wrote nothing until #1327 (the item after next). The location filter still narrows the items the page shipped,
  as on `/` and every sliced listing: the routes and the JSON peer do
  not read location parameters. On `/tags/<id>` that is new (the page
  shipped the catalogue before), so with location on, a tag's match
  past its first page is reachable only by clearing the location;
  a server-side location filter for every sliced listing is a
  follow-up. A query key given twice counts with its
  first value on both tag routes, as on `discover/[page]`:
  `/tags/<id>/<n>?categories=a&categories=b` answered HTTP 500, and
  `/tags/<id>` would have once it read its query. A tag id with a comma
  does not survive the move to the main listing: `?tags=` is a comma
  list on every listing (the tag bar on `/` writes it the same way), so
  the destination reads it as two tags. The catalogue has none; a
  lossless list format would change every filtered URL, so it waits for
  a tag that needs it.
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
- [x] A filter edit on a category page goes through the server.
  `/categories/<id>` reads `q`, `sort`, `tags` and `page` and slices on
  the server, but the URL sync wrote nothing there
  (`filterEditWritesURL`), so a search, sort or tag picked in the
  browser narrowed only the 12 items the page shipped: the numbered bar
  (#1326) kept the category's unfiltered page count, infinite scroll
  appended its unfiltered pages, and each page showed only the matches
  in its own slice (review: CodeRabbit on #1326). A filter edit on
  `/categories/<id>` now writes the URL as one on a tag's listing does,
  less the path's own category (`filterEditTarget`: picking the tag
  `open-source` on `/categories/developer-tools` writes
  `/categories/developer-tools?tags=open-source`, never `categories=`),
  and `FilterURLParser` keeps the path's category whatever
  `categories=` the query names. A category selection other than the
  path's own (another category picked in the sidebar's filter mode, a
  second one Ctrl-clicked, the category's chip removed, Clear all) asks
  for items the page does not ship, so it opens the main listing with
  that selection (`/?categories=a,b`, the locale's `/` for none). An
  edit made on `?page=<n>` opens page 1 with the new filters: the
  search the sync writes never carries `page`. The edit does not move
  when the URL already shows its filters by value
  (`shownFilterSearch(…, 'category')`, which ignores `page` and the
  path's dimension), so the parser copying `?tags=x&page=2` into the
  state stays on page 2. A path naming the category by its display name
  selects the id the route resolved (`pathCategory`). The route and its
  cached twin slice through one function (`categoryListingPage`,
  `lib/category-listing-page.ts`) that reads the first value of a
  repeated key: `?tags=a&tags=b` answered HTTP 500. The plain URL and
  `?page=<n>` without `q` / `sort` / `tags` still go to the cached twin,
  which moves from `cached-category/[category]/[page]` to
  `categories/[category]/cached/[page]`, so that
  `categories/[category]/layout.tsx` holds the filter state across the
  switch to the dynamic route, as the tag's layout does: without it the
  first write remounted the listing and the search box lost its focus.
  The rewrite skips a category whose id is `category`, since
  `categories/category/...` is the alias route (the tag rewrite skips
  `tag` the same way), and `proxy.ts` answers the twin's path with 404.
  The alias routes still write nothing. A path is a category's listing
  only with nothing but a locale before `/categories`: `/tags/categories/2`
  is page 2 of the tag `categories`, whose edits stay on that tag (and a
  tag's listing likewise, so the alias route `/categories/category/tags/2`
  writes nothing). The id
  the route resolved wins over the path's spelling, so on
  `/categories/Project%20Management` (the category `pm`) a category whose
  id is `project-management` is another category. `shownFilterSearch`
  reads a near-me search's radius as the parser does (50 km without a
  usable `radius=`), so `?page=2&near_lat=<lat>&near_lng=<lng>` stays on
  page 2 (review: CodeRabbit).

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
  items append, URL doesn't advance; after a page that
  repeats the first one, the next loads without another scroll (#1346).
- `listing-infinite-scroll-taxonomy.spec.ts` — in infinite mode,
  scrolling a category with two pages and `/tags/<id>/2` of a tag with
  three sends `category=<id>` / `tag=<id>`, every item returned is in
  that category or has that tag, and the appended slugs equal the grid of
  `/categories/<id>?page=2` / `/tags/<id>/3`; scrolling `/tags/<id>` of a
  tag with 13 to 60 items shows its first 12, sends `tag=<id>` for the
  next pages, appends the grid of `/tags/<id>/2` and ends with each item
  once (it sent no request while `/tags/<id>` shipped the catalogue); in
  standard mode `/tags/<id>` shows 12 cards above a bar whose last page
  is the tag's, and its page 2 link opens `/tags/<id>/2`; picking Name
  Z-A on `/tags/<id>` writes `/tags/<id>?sort=name-desc` and shows the
  first page `/api/items/listing?tag=<id>&sort=name-desc` lists, and
  its page 2 link opens `/tags/<id>/2?sort=name-desc` with the sorted
  page 2 and stays there; typing a word of the tag's first item into
  the search box keeps its focus across the switch from the cached twin
  (`page.keyboard`), writes `/tags/<id>?q=<word>` and shows what
  `tag=<id>&q=<word>` lists; picking a second tag in the tag bar opens
  `/?tags=<id>,<other>` with that listing, and Clear All opens `/` with
  catalogue page 1; `/tags/<id>/2?sort=name-desc&utm_source=e2e` stays
  on page 2, and picking Name A-Z there opens `/tags/<id>` with the
  sorted first page.
  In CI they run on the e2e catalogue's `developer-tools` category (31
  items) and `open-source` tag (30 items), written by
  `apps/web-e2e/scripts/seed-ci-content.sh`; on the earlier three-item
  catalogue no category or tag had a second page and they skipped.
  "engagement counts that arrive after scrolling keep the loaded pages
  and show on every card" holds the answers of `/api/items/engagement`
  back until every item of the tag is on the page, in the default order
  and sorted by name; the grid fell back to 12 items before #1339, only
  the first 12 cards got counts before #1340, and no card did when
  sorted by name before #1341.
- The browser tests that compare a listing page with the API drop the
  cached pages first (`helpers/refresh-listings.ts`), as a kept page can
  have an older order. That pages and API follow one activity is a unit
  test with two copies of the module, one of them renamed as by the
  minifier (`popularity-listing.spec.ts`).
- `listing-popularity-order.spec.ts` — the listing's pages follow the order
  `/api/items/popularity-scores` reports, each item once, featured items
  first; the page shows the API's order and keeps it once the counts are
  in. Unit tests cover the order itself (`lib/__tests__/popularity.spec.ts`)
  and where its activity comes from, with the fallbacks to the date order
  (`popularity-listing.spec.ts`), and an order that changes while a
  visitor scrolls (`infinite-scroll-late-engagement.spec.ts`).
  Two items the admin features lead the reported order and the cached home
  page at the next visit, in their "Display Order", change places when one
  is moved, and go back when they are removed. Unit tests cover the end
  date, the fallbacks and the cache (`popularity-listing.spec.ts`), and the
  admin routes and the order of both lists
  (`admin-featured-items.spec.ts`).
- `card-engagement-counts.spec.ts` and
  `tests/client/favorites-engagement-counts.spec.ts` — every card of a
  collection page, of both groups of an alternatives page, of an item
  page's similar items and of the favorites page (the favorites, the
  items recommended under them and, with no favorites, two pages of
  popular items) shows its own item's views; a collection and the
  favorites sorted by popularity follow them, mixed with the dates; the item and favorites
  pages ask only for the items they show. All six failed before #1342.
  They use the `scroll-collection` collection and the `grid-maker`
  alternatives of `seed-ci-content.sh`.
- `listing-home-two-per-page.spec.ts` — on HOME_TWO with 24 and with 6
  items per page (`localStorage`), the standard bar of `/`, of a category
  and of `/tags/<id>/1` ends at the server's last page, and the tag's
  last page lists its last items; with 24 per page infinite scroll shows
  every item of a category once (never asking past its last server page)
  and appends the rest of a tag on `/tags/<id>/2`. All eight failed on
  develop's build. A ninth test checks that `/tags/<id>`, sliced on the
  server since #1324, pages by the server's 12 at 24 per page: 12
  cards above a bar whose last page is the tag's (it checked the
  visitor's 24 while `/tags/<id>` held the tag whole).
  On the e2e catalogue (`seed-ci-content.sh`) eight of the nine run;
  the category infinite-scroll test needs a category of 37 to 120
  items and skips.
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
  In CI they run on the e2e catalogue's `developer-tools` category (31
  items, three pages; `seed-ci-content.sh`).
- `listing-category-filter-url-writes.spec.ts` — on HOME_ONE in standard
  mode, on a category with three pages: picking a tag in the tag bar
  writes `/categories/<id>?tags=<tag>` (no `categories=`) and shows page
  1 of `/api/items/listing?category=<id>&tags=<tag>` above a bar whose
  last page is that listing's, and its page 2 shows the API's page 2;
  typing a word of the category's item slugs into the search box keeps
  its focus across the switch from the cached twin (`page.keyboard`),
  writes `/categories/<id>?q=<word>` and shows what
  `category=<id>&q=<word>` lists, its last page included;
  `/categories/<id>?tags=<tag>&page=2` stays on page 2, and picking
  Name Z-A there opens `/categories/<id>?tags=<tag>&sort=name-desc` with
  the API's sorted page 1. In infinite mode, scrolling after a tag is
  picked sends `category=<id>&tags=<tag>` and appends the API's page 2.
  On HOME_TWO, its own tag selector and sort selector write
  `/categories/<id>?tags=<tag>` and then `&sort=name-desc`, with the
  API's first page and the tag's last page in the bar. The four HOME_ONE
  tests failed on develop's build: the URL never took `tags=`, `q=` or
  `sort=`. In CI they run on the e2e catalogue's `developer-tools`
  category (31 items, three pages; `seed-ci-content.sh`).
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
layouts. `apps/web/lib/__tests__/listing-grid-per-page.spec.ts` covers
`listingGridPerPage` and models the grid's bar and infinite scroll with
the paging hooks' formulas over the real `/api/items/listing` route, for
page sizes 1, 6, 12, 24 and 100: the bar ends at the last non-empty
server page and scrolling from page 1 or 2 shows the rest of the
listing once; wiring checks pin the grid and the hooks' formulas, and
that both collection layouts hand the grid `listingGridTotal`.
`apps/web/lib/__tests__/infinite-scroll-late-engagement.spec.ts` runs
the real `useItemEngagement`, `applyFeaturedFlags` and
`useServerInfiniteLoading` in React DOM: the loaded pages, and a page
still on its way, stay when the counts or the featured items arrive
late, and the first page's cards get them; other first-page items,
another order, page, total, language or filters start the list over.
It also checks that each loaded page asks for its own items' counts
once and shows them, whatever order the answers come in, that a failed
answer keeps the page, and that counts asked for before the listing
changed are dropped; a wiring check pins that the listing asks for them
in every order. `apps/web/lib/__tests__/card-engagement-wiring.spec.ts`
reads every component that draws an item card and fails on one that
does not ask for the counts, since such a card shows 0 without an error.
`apps/web/lib/__tests__/tag-route-server-slice.spec.ts` covers
`tagListingPage` (pages, sort and default sort, search and categories),
checks that page 1 of `/tags/<id>` followed by the pages the real
`/api/items/listing` route returns for `tag=<id>` lists each of the
tag's items once and in order (with and without `sort` / `categories`),
covers `isTagListingPath`, `tagListingSegment`, `filterEditTarget`
(stays on the tag's page for its own tag, by id, segment or case;
sends an edit on a later page to the tag's first page; opens the
locale's main listing for any other selection) and
`filterEditWritesURL`, and wiring checks cover both tag routes, the
twin, its layout, the rewrite, `proxy.ts`, the URL sync and the parser
(which reads the path's tag on `/tags/<id>/<n>` too: it read only
`/tags/<id>`, so the tag dropped out of the filter state on page 2,
and with this change that sent `/tags/gtd/2?sort=x` to `/?sort=x`).
`apps/web/lib/__tests__/category-page-links.spec.ts` covers
`listingPageHref` in both styles (filters kept, `page` replaced or
dropped for page 1), checks that every page of a 6-page bar opens the
page the category route reads (`paginateMeta(sp.page ?? 1)`) on a URL
the cached twin serves and that equals the page's canonical, and wiring
checks that the category route passes `pageStyle="query"` and its
canonical path, that `pageStyle` reaches the grid in both layouts, and
that the hook builds its URL with `listingPageHref` and navigates with
the router of `@/i18n/navigation`.
`apps/web/lib/__tests__/category-filter-url-writes.spec.ts` covers
`categoryListingPage` (pages, search, tags, sort and default sort, the
first value of a repeated key), checks over a 90-item fixture that for
several searches, tags and sorts every page of the bar
(`listingPageHref(…, 'query')`) and every page infinite scroll asks for
(`buildListingPageUrl`, sent to the real `/api/items/listing` route)
list the same items, and the bar's last page is the filtered total's;
covers `isCategoryListingPath`, `categoryListingSegment`,
`filterEditTarget` (stays on the category's page for its own category,
by id, segment, display name or a malformed segment; drops `page`;
opens the locale's main listing for any other selection),
`shownFilterSearch(…, 'category')`, the write tracker on a category
path and `filterEditWritesURL` (alias routes still write nothing); and
wiring checks cover the layout, the twin, the rewrites (matched with
`path-to-regexp` as Next does: the plain URL and `?page=2` reach the
twin, a filtered URL and a category whose id is `category` do not),
`proxy.ts`, the URL sync, the filter state and the parser.

Validated end-to-end against `demo.ever.works` after the final
cascade — see [`log.md`](../../log.md) entries for 2026-05-10 and
2026-05-11.

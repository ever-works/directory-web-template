---
id: spec-061-shared-item-parse-cache
title: Spec 061 — Fast, cached directory pages
sidebar_label: 061 Fast cached pages
---

# Feature spec — `061-shared-item-parse-cache`

> **Status:** in-progress (shipped in code; measured on a local production build with `awesome-mcp-servers-data`, not yet on a live site)

## 1. Summary

Public directory pages (home, item, category, tag, static pages) in every locale are
rendered once and then served from the cache (ISR), and are cacheable by a CDN. Not
covered: listing URLs with filters (`q`, `sort`, `tags`, `categories`; R2), and the
category/tag/collection index grids and per-visitor pages (R5), which still render per
request with `private, no-store`. Item YAML
is parsed once per file version and shared by every locale. Memory stays bounded. A content
sync swaps in new data without flushing everything at once.

## 2. Motivation

On 2026-11-14 `mcpserver.ever.works` (4,105 items, 21 locales) started failing readiness
probes and answering 503 under crawler traffic. Localized item pages took 5–12 s. Sites on
the `k8s-works` cluster (2 GiB limit) were being OOM-killed (timetrack.ever.works over 1,000
restarts); mcpserver.ever.works sat at about 3 GiB RSS. The owner's bar: directory pages
must load instantly.

Found on a local production build with that data repo:

- **Every public page rendered on every request.** The root layout read the locale with
  next-intl's `getLocale()` before `[locale]/layout.tsx` set it, so it fell back to the
  request headers. `AiChatMount` in the shared layout read `cookies()` and the session. No
  page called `setRequestLocale`. Dynamic segments had no `generateStaticParams`. The item
  page read comments for a tenant resolved from the session and headers.
- **Every locale re-parsed every item.** `fetchItems({ lang })` read and YAML-parsed all
  4,111 item files (about 3.5 s of CPU), separately for each locale and option set
  (`{ lang }`, `{ lang, sortTags }`): up to 42 walks of the same files. Each locale kept its
  own parsed copy, and Next.js loads `lib/content.ts` once per runtime (pages, route
  handlers/instrumentation), so twice.
- **Every 5-minute sync flushed everything**, even when the pull brought nothing; its
  in-memory clear never reached the page runtime's copy of the caches, and its
  `revalidateTag` calls were skipped whenever its timer ran in a render's context.
- `config-manager` re-read and YAML-parsed `works.yml` on every settings getter, about 20
  times per page render; `getCachedConfig` revalidated every 60 s.
- A directory with no YAML made every listing walk sync the repo and clear all caches.
- The tags pages counted every tag twice (shared maps mutated by `populate()`).

## 3. Requirements

**Cached pages**

- **R1.** Item and tag pages are ISR for every slug (`generateStaticParams` returns `[]`).
  Since Spec 020's tag slice (#1324) the tag page reads `q`, `sort` and `categories`, so its
  plain URL is served by the cached twin `tags/[tag]/cached` (R2) and filtered URLs by the
  dynamic `tags/[tag]`.
- **R2.** Plain home / `/discover` / `/discover/<n>` and category / `?page=<n>` URLs are
  rewritten (`next.config.ts`, `missing` query conditions) to cached twin routes. URLs with
  `q`, `sort`, `tags` or `categories` (discover), or `q`, `sort`, `tags` (category, which
  reads no other filter), reach the existing dynamic routes unchanged, as do page numbers
  that are not 1-999999 without a leading zero. A plain `/tags/<id>` goes to
  `tags/[tag]/cached`; with `q`, `sort` or `categories` (the filters it reads) it reaches
  `tags/[tag]`. `proxy.ts` answers direct requests for the twin paths with 404
  (`isCachedListingTwinPath`; its matcher names `/tags/:tag/cached` too, since the page
  matcher skips a tag id with a dot such as `node.js`, and `/tags/tag/cached` stays with
  the alias route `tags/tag/[...tags]`, which is also why a tag whose id is `tag` is not
  rewritten: its twin path would reach the alias), and the listing twins 404 on anything but
  a page number. The category twin is `categories/[category]/cached/[page]` (it was
  `cached-category/[category]/[page]` until Spec 020's category filter writes, #PRNUM), so the
  filter scope in `categories/[category]/layout.tsx` wraps it and the dynamic route; the
  `proxy.ts` matcher names `/categories/:category/cached/:page` as it does the tag twin, and a
  category whose id is `category` is not rewritten, since `categories/category/...` is the
  alias route.
- **R3.** Nothing in a cached page reads the request: the document shell
  (`<html lang dir>`, fonts, providers) moves from the root layout into `[locale]/layout.tsx`
  (`components/layout/document-shell.tsx`), with `[locale]/not-found.tsx` so localized 404s
  keep their `lang`/`dir`; public pages call `setRequestLocale`; the chat
  launcher resolves auth in the browser and the test-override cookie is read only where
  test overrides are allowed; app-wide `useSearchParams()` sits behind its own Suspense
  boundary and the listing grid reads the query from context.
- **R4.** The item page reads comments for a tenant resolved without the request: the
  tenant of a database with exactly one tenant row, if active (and, when `TENANT_ID` is
  set, only if that row is `TENANT_ID`), looked up in parallel with the item. Otherwise it
  prefetches nothing (and the Product JSON-LD has no `aggregateRating`) and the browser
  loads the comments through the API. `TENANT_ID` alone is not enough: it pins anonymous
  requests to one tenant, but a signed-in visitor resolves to their session's tenant.
  When a second tenant row is inserted, cached item pages are marked stale so they
  regenerate without the previous single tenant's comments.
  Required bound: those comments and the `aggregateRating` built from them leave the
  origin's cached HTML within one page lifetime (600 s) after the insert, and the CDN's
  copy within its `s-maxage` (600 s) after that. Where the insert runs inside a render,
  Next cannot revalidate, and the page lifetime is what enforces the bound; a restart
  clears the in-memory page cache at once. The comments are the first tenant's public
  comments, already shown to every visitor of its pages. Shared HTML carries no tenant's
  comments while several tenants exist, until the page cache is tenant-aware (Q-061f).
  The comments hook always refetches on mount, as the hydrated ones can be minutes old, and
  cancels that refetch before writing a new or edited comment, then reloads the list. A
  failed item read is an error, not a 404, so a regeneration that fails keeps the last good
  page; a slug that cannot name an item is still a 404.
- **R5.** Per-visitor segments (auth, dashboard, client, admin, favorites, submit, pricing,
  surveys, sponsor, newsletter) and the index grids that read `useSearchParams()` without a
  boundary (categories, tags, tags/collections paging, collections) are pinned to
  `force-dynamic`: rendered per request, as before.
- **R6.** The runtime page cache stays in memory, LRU-bounded by `NEXT_CACHE_MAX_MEMORY_MB`
  (default 256, ~390 pages in ~360 MB: a cached item page is counted as ~0.65 MB and
  measured ~0.9 MB of heap; 64 held ~70 pages, and crawlers evicted even the home page on
  mcpserver.ever.works; 256 keeps the measured peak near ~1.45 GB on 2 GiB pods),
  and is written to disk only with `NEXT_ISR_FLUSH_TO_DISK=true`: `apps/web/cache-handler.cjs`
  is Next's own cache handler without disk writes. `experimental.isrFlushToDisk` keeps its
  default, because turning it off also turns off the optimized-image disk cache.

**Content loading**

- **R7.** An item's base YAML is parsed once and reused until its mtime or size changes,
  shared by all locales and option sets (`lib/item-file-cache.ts`); a locale shallow-copies
  it and overlays `<slug>.<lang>.yml` only when the directory listing shows one. IO errors
  are reported, never cached, and retried. Concurrent walks that saw the same directory
  version share one walk; only the newest walk's snapshot is kept.
- **R8.** `categories.yml` / `tags.yml` / `collections.yml` and their overlays are parsed
  once per file version; callers get copies (arrays included). The directory cache stores
  copies, so counts are right for every option set.
- **R9.** Content caches live on `globalThis`, shared by every runtime in the process.
  Per-locale listing results are LRU-bounded (`CONTENT_LISTING_CACHE_MAX_ENTRIES`,
  default 16) and never older than the snapshot TTL.
- **R10.** `config-manager` reuses the parsed config while the config files' mtime/size
  are unchanged (and drops it after its own writes) and hands out copies.
  `getCachedConfig` is keyed by the content revision with the 10-minute config TTL (it was
  60 s, which capped every cached page's lifetime and `s-maxage` at 60 s); config writes
  revalidate the content tag.
- **R11.** A listing walk that hit IO errors, or started before a cache clear, does not
  store its result.

**Sync**

- **R12.** The sync invalidates content caches only when the content checkout's HEAD
  (loose, packed or detached ref) moved since the last invalidation, or at least hourly; a
  checkout without a readable HEAD every time, as before; the first sync after start-up
  skips it when its pull did not move HEAD. In-memory caches are always cleared then; cache tags
  that could not be revalidated in the timer's context (render phase, or no request) are
  retried on later syncs. After an invalidation the default locale is re-walked in the
  background (stat only; changed files re-parsed) while cached pages keep being served
  (stale-while-revalidate). The location index is rebuilt for each new commit; a rebuild
  that throws or reads no items is retried on the next sync, one with failed items at most
  hourly.
- **R13.** The missing-YAML repair runs once per distinct set of YAML-less directories;
  concurrent walks wait for it. A repair whose pull was skipped (too soon after the last)
  or failed is tried again by a later walk.

**Memory**

- **R14.** On the server, React Query schedules no timer of 60 s or more, and the server
  query client's `gcTime` is `Infinity` (`lib/query-client.ts`). During SSR every
  `useQuery` scheduled its garbage-collection timer (hooks pass 5 minutes to a day), and a
  timer started during a request keeps that request's whole async context alive until it
  fires: render streams, RSC payload, request stores. Under crawler load that grew the
  heap by gigabytes (a heap snapshot after 75 s of load: 452 MB under the 5-minute timer
  list alone, ~11 timers per request). Short timers (retry back-off, at most 30 s) still
  run.
- **R15.** The server reads the default locale's content in the background when it starts
  (`instrumentation.ts`; production servers only, not Vercel or `next dev`). A request for
  the default locale's listing joins that read; other reads share its directory walk and
  parsed item files. The
  home page lists the whole catalogue: on a busy node its first render, together with the
  start-up content sync (pull, cache clear, location index rebuild), took minutes, and
  after the release a mcpserver.ever.works pod used up its `GET /` startup probe (10 s
  timeout, 30 tries) and was restarted. The probe itself moved to `/api/health` with
  surge-first rollouts in the Ever Works k8s plugin (platform), not in this template.
- **R16.** An item's `updated_at` is optional. Without it the item is still listed, with no
  `updatedAt`. It sorts as the oldest, gets no recency score, uses the sitemap's fallback
  date and is left out of the RSS/Atom/JSON feeds (like an undated post). `yyyy-MM-dd HH:mm`
  is the data repositories' form; an ISO timestamp or a bare date is read too
  (`lib/item-updated-at.ts`, used by `parseItemYaml` in `lib/item-yaml.ts`). Before, date-fns `parse(undefined)` threw and the parser
  dropped the item: three mcpserver.ever.works items were missing until their data was
  fixed. There is no fallback to the file's last commit date, because walking the content
  checkout's history for each undated file costs more than the date is worth.
- **R17.** No localized page is prerendered at build: the locale layout's
  `generateStaticParams()` returns `[]` (any locale renders on demand, `dynamicParams`), and a
  page that is not `force-dynamic` names no locale in its own `generateStaticParams()`. Images
  are built without content (the content is cloned at run time), so a build-time copy is the
  no-data version, and with the cache in memory only (R6) Next read that copy back from disk
  whenever an entry was missing (a new pod, or an eviction) and served it `STALE`. Before, the
  layout prerendered `en`: `/en/about`, `/en/alternatives`, `/en/comparisons`, `/en/cookies`,
  `/en/docs`, `/en/faq`, `/en/help`, `/en/map`, `/en/privacy-policy` and
  `/en/terms-of-service` were on disk in their no-data form, and on all 15 classic sites
  about 1 uncached request in 6 to 12 got that copy: a 404 on `/alternatives` and `/map`,
  generic text on the others (2026-12-10). A missing entry now renders again (`MISS`).
- **R18.** A localized page that is not rendered per request (`force-dynamic` in the page or a
  layout above it) calls `setRequestLocale(locale)`, so next-intl's server helpers do not read
  the locale from the request headers. Since R17 such a page is first rendered on a request, as a
  cached render, and a cached render that reads the request (headers, cookies, the query string)
  fails with `DYNAMIC_SERVER_USAGE`, a 500. While `en` was prerendered, the build caught that read
  and quietly made the route per request. The blog pages never set the locale, so after R17
  `/blog`, `/blog/category/<slug>` and `/blog/tag/<slug>` answered 500 (stage e2e, 2026-12-10).
  The three blog listings are `force-dynamic` as well: they search (`q`) and paginate (`page`)
  from the query string on the server, and a cached copy would answer every query with the first,
  unfiltered page; `/blog` was per request before R17 too. `build-time-prerender.spec.ts` checks both.
  Q-061g.
- **R19.** The search box keeps its focus, caret and text when a filter edit moves the listing
  between a cached twin and its dynamic route. `/` is served by `discover/1/cached` and `/?q=…`
  by `discover/1`: two route segments, so the first edit's debounced `router.replace('/?q=…')`
  (and the clear back to `/`) replaced the whole listing. The box lost the focus to `<body>`, the
  next keystrokes were lost ("tes" + "t" stayed "tes"), and the new `FilterProvider` started
  empty until its `FilterURLParser` read the URL. The filter scope (`FilterProvider` and
  `FilterURLParser`, `(listing)/listing-filter-scope.tsx`) now lives in
  `discover/[page]/layout.tsx`, above both routes, and `Listing` renders its own scope only
  elsewhere; the layout reads no request, so the twin stays cached. The box is still a new
  element (the sidebar that holds it shows the filtered total, which only the page has): while it
  unmounts it records its caret in the scope, and the visible box that mounts in the same React
  commit takes the focus and caret back (`lib/utils/search-focus-handoff.ts`, layout effects, so
  no keystroke falls in between; a record nobody takes in that commit is dropped). A tag's
  page (#1324) and a category's page (#PRNUM) switch too: their scope lives in
  `tags/[tag]/layout.tsx` and `categories/[category]/layout.tsx`, above the twin and the
  dynamic route, as discover's does. The category alias routes (`/categories/category/<id>`)
  write no filter URL, so they never switch.
  A new page number is a new `[page]` segment and a new filter scope, as before.
  Because the scope now outlives the switch, its state has to follow every URL that lands, as
  a fresh scope did: the filter setters compute the new value before the URL write reads it
  (a state updater ran too late and wrote `?tags=x` back after a link to `/`); a URL that
  lands while `FilterURLParser` is still applying the previous one is parsed once that is done
  instead of being dropped, at once if the user edits a filter meanwhile, and that replay
  leaves alone every filter the user changed after the URL landed; and a URL that loses `sort=`
  (or "clear all") restores the configured `homepage.default_sort` without writing the URL, as
  a fresh load shows it. When the same URL change also cleared a tag or the search, whose write
  was scheduled with the old sort, that write is replaced by one without a sort (else
  `?sort=<old>` came back).
  Every filter setter's URL write carries the other filters from the scope's refs, the sort
  included (`getExtraFilterStateFields`; the write leaves out the site's default sort,
  `homepage.default_sort`, which a URL without `sort=` shows, Spec 020). The
  location setters (near me, radius, city, country, clear) built their own field list without
  `sort`, so on `/?sort=name-desc` picking a city wrote `/?city=x` and the parser reset the
  listing to the default sort; clearing the location wrote `/`, which the cached twin serves
  with the default sort. The parser still parses `sort=` last: a sort restore has to replace the
  write a location change on the same URL scheduled with the old sort.
  The default left out of the URL is the site's, not always popularity: with
  `homepage.default_sort: name-asc`, every filter edit wrote `sort=name-asc`, so clearing the
  last filter left `/?sort=name-asc`, which the rewrite sends to the dynamic route instead of the
  cached twin. A URL that loses `sort=` restores that default (`?sort=popularity` going away on
  such a site means `name-asc`), and the restore does nothing when the sort already is it.

## 4. Out of scope

- The tag page sent the whole catalogue (6.3 MB of HTML in this data set): its in-page tag
  filter was a client-side multi-select over those items (Q-061d). Spec 020 (#1324) now
  ships page 1 of the tag, and a tag selection other than the page's tag opens the main
  listing with it.
- On the cached twins the server renders with the internal path, so `usePathname()`-based
  active states (header) can differ until the first client navigation (Q-061e).
- Sending only the message namespaces client components use (a page carries the whole
  `messages/<locale>.json`, ~200 KB of its ~350 KB).
- Making the category/tag/collection index grids and the paged tag routes cacheable.
- Replacing the `yaml` parser; warming the parse cache at process start.

## 5. Results

Local production build (`next build` + `next start`), same machine, same copy of
`awesome-mcp-servers-data` (4,212 items), content sync pulls off, same script
(`origin/develop` 18873252 → this change). "Warm" is the median of five repeats after the
first request; over localhost, so it includes transferring the page.

| | Before | After |
|---|---|---|
| Item page, warm (en / de) | 131 / 111 ms | 33 / 24 ms |
| Home, warm (en / de) | 142 / 155 ms | 33 / 34 ms |
| Category, warm (en / de) | 176 / 187 ms | 31 / 31 ms |
| Tag page (6.3 MB), warm (en / de) | 870 / 1,010 ms | 155 / 168 ms |
| First German item request (new locale) | 4,012 ms | 353 ms |
| First request of other page types | 160–1,030 ms | 180–1,090 ms |
| 210 distinct item URLs, 21 locales, 4 concurrent | 84.7 s; p50 373 ms, p90 1.67 s, p99 18.7 s | 37.8 s; p50 659 ms, p90 0.95 s, p99 1.55 s |
| Same 210 URLs again | 15.9 s; p50 286 ms | 2.9 s; p50 48 ms |
| RSS / heap after both crawls (after GC) | 1,221 / 914 MB | 800 / 523 MB |
| `Cache-Control` on public pages | `private, no-cache, no-store` | `s-maxage=600, stale-while-revalidate=…` |

Item walk (the `fetchItems` body) on its own: first locale 2.7–3.8 s → 2.4 s; each further
locale or option set 2.7–3.8 s → 5–9 ms; after a cache clear 0.36 s once.

A first view of an uncached page costs more CPU as ISR (HTML plus RSC payload, stored)
than a dynamic render did, so the p50 of the new-URL crawl is higher; p90/p99 and the wall
time are much lower, and every later view is a cache hit. The very first request after
process start (module loading plus the first parse of every item file) took 4.2 s before
and 4.7–8.4 s after across runs; it is dominated by module loading on this machine.

**Sync under load.** A prod-like content checkout (isomorphic-git clone, as the sync
makes it) rewound to the commit before the 106-item merge that preceded the
`mcpserver.ever.works` OOM kills; 9 minutes of crawler load (4 concurrent, item, home,
category and tag pages over 21 locales); the regular 5-minute sync pulls the merge
mid-load. RSS sampled every 0.5 s.

| | Before | After |
|---|---|---|
| RSS under load | climbs linearly, 3.3 GB at 5 min | flat, 0.85–1.15 GB |
| Peak RSS | 4,603 MB | 1,160 MB |
| At the sync | +~800 MB in ~45 s, requests stalled 17 s | no spike, no stall; done in 9 s |
| Cache tags revalidated by the sync | no (skipped: render phase) | yes |
| Live after a forced GC at the end | 4,277 MB | 509 MB |

The growth was R14's timers, present on `origin/develop` too; without R14 this change grew
faster in the same test (5.3 GB: more pages served per second, each leaving its timers).

## 6. Tests

- `apps/web/lib/__tests__/item-file-cache.spec.ts` — parse once, single-flight, mtime
  re-validation, IO errors not cached, missing/fallback YAML, removed items, translations.
- `apps/web/lib/__tests__/content-revision.spec.ts` — loose, packed, detached and unborn
  HEAD, refs outside `.git`.
- `apps/web/lib/__tests__/cacheable-public-pages.spec.ts` — source guards against the
  request-scoped reads that made pages dynamic, for the rewrite conditions and for the
  server-side React Query timers (R14).
- `apps/web/lib/__tests__/item-updated-at.spec.ts` — R16: missing, unreadable and other
  date forms, undated items in the feeds, and the parser keeping an undated item.
- `apps/web/lib/__tests__/page-cache-handler.spec.ts` — the cache handler extends Next's,
  writes nothing to disk unless asked, and keeps Next's 2 MB data-cache entry limit.
- `apps/web/lib/auth/__tests__/shared-render-tenant.spec.ts` — the shared-render tenant pick.
- `apps/web/lib/seo/__tests__/item-rating-wiring.spec.ts` — updated for the shared-render
  tenant.
- `apps/web/lib/utils/__tests__/search-focus-handoff.spec.ts` — R19: the focus handoff (same
  commit only, shown box only, caret kept inside the value) and its wiring (the discover layout
  holds the filter scope, `Listing` skips its own there, the box hands over in layout effects),
  and the kept scope following the URL (setters, parse replay, silent default-sort restore,
  every setter write, the location ones included, carrying the sort, which `buildFilterSearch`
  leaves out when it is the site's default: `filter-url-writes.spec.ts`).
- `apps/web-e2e/tests/public/search.spec.ts` — R19: on a production build, typing "tes", waiting
  for `?q=tes`, then typing "t" gives "test" in the still focused box; a caret moved to the start
  stays there; clearing back to `/` keeps the focus; the Home link right after `/?tags=x` or
  `/?tags=x&sort=name-desc` lands on `/` with no query and shows the unfiltered listing; with
  the page clock paused, a search typed while that link's URL waits for its replay is kept and
  written without the tag.

---
id: popularity-order
title: Popularity Order
sidebar_label: Popularity Order
---

# Popularity Order

"Popularity" is the default order of the listing. It shows featured items first, then new items and the ones people use, mixed. `apps/web/lib/popularity.ts` holds the whole rule; the server's listings and the grids sorted in the browser both call it.

## How an item gets its place

1. **Featured items come first:** those with `featured: true` in their file and those an admin features at `/admin/featured-items`. Those of the admin go first, by their "Display Order" with the lowest number first, then those only their file features. Items that share a number are ordered among themselves by the steps below, and so are those without one and the rest.
2. **Place by date.** The newest item (`updated_at`) has place 1.
3. **Place by activity.** The most active item has place 1. The activity is one number made of:

   | Signal | Counts as |
   |---|---|
   | Views | `0.5 * log2(1 + views / average)`, the average over the items with views, at least 10 |
   | Votes | `log2(1 + upvotes - downvotes)`, never below 0 |
   | Favorites | `log2(1 + favorites)` |
   | Comments | `log2(1 + comments)`, one per person, by its stars: five count 1, one counts 0, none given 0.5 |

   What people did counts half after 180 days, a quarter after 360, and so on.
4. **Both places are added up:** `1 / (10 + date place) + proof / (10 + activity place)`, where `proof = activity / (activity + 1)`. The highest sum comes first. Items that tie keep the order they came in.

An item can so reach the first page by being new, by being used, or by some of both.

## Why places and not points

Points have to weigh days against counts, and no weight fits every site. Tried on two live catalogues and a made-up busy one, adding up points either buried every new item (busy site: 3 of the first 36) or changed nothing (quiet sites, where most items share one date). With places, the first pages hold both on each of them.

- **No activity yet:** the order is newest first, as before.
- **Crawlers** open every page of a catalogue. Views are compared with the site's average, so views every item has change nothing.
- **Faked views** help little: views are anonymous and count half, and 20,000 of them on an old item put it at about place 200 of 3,000 on the busy site.
- **One view** proves little: `proof` keeps it from lifting an old item. A vote, a favorite or a comment needs an account and counts for more.

## Where the activity comes from

`withActivity(items, sort)` (`apps/web/lib/popularity.server.ts`) puts the number on each item as `item.popularityActivity` before `sortItems`. The home and discover pages, category and tag pages and `/api/items/listing` all do this, so infinite scroll continues the order of page 1. The other sort orders do not read it.

- It is read for the whole site at once and cached for an hour (`CACHE_TTL.ACTIVITY`), so a new vote can take up to an hour to show in the order. The counts on the cards stay current.
- Pages and API routes follow the same answer. The build gives them a copy of the module each, so the answer is kept on `globalThis` and the cache entry has a key of its own (`siteCache`), as Next.js makes the key from the code otherwise. Several servers, each with a cache of its own, read at different times and can differ for up to an hour.
- It follows the tenant in `TENANT_ID`, else the only tenant of the database. With several tenants and no `TENANT_ID` there is no activity, as a cached page must not depend on who asks.
- Without a database, or when it fails or takes longer than two seconds, the listing is newest first. After a failure it is not asked again for a minute.

A page kept in the page cache can show the order of the hour before while the next ones have the new one: for about ten minutes on a site with visitors. A kept page that expired is still given to the next visitor and then made again, so on a quiet site the first visit can show an older one. Infinite scroll then leaves out an item that comes again, and reads the loaded pages again, the first and the last ones first, until it has the one that moved up in its place (`use-server-infinite-loading.ts`).

Collection pages and a person's favorites are sorted in the browser by the counts their cards show (`/api/items/engagement`), with the same rule and without the fading.

## Where the admin's featured items come from

`withActivity` also sets `featured` and `featuredOrder` on the items in the `featured_items` table, through `withFeatured` in the same file. The favorites and collection pages call `withFeatured` themselves, as they sort in the browser.

- A change in the admin panel shows on the next visit: the admin routes drop the cached list and every listing page (`invalidateFeaturedItems`), also those from a build without a database. A CDN, or another server with its own cache, can keep the old order for up to ten minutes.
- An item stops leading when its "featured until" date passes, or up to ten minutes later on a cached page.
- The panel's "Display Order" decides which comes first: the lowest number, as its arrows do. A new item starts at 0. The panel's list and `/api/featured-items` are sorted the same way.
- A `featuredOrder` in an item's file does not count.
- The tenant and the fallbacks are those of the activity. When only one of the two cannot be read, the other still counts.

## Looking at it

`GET /api/items/popularity-scores?limit=20` lists the items in this order with their activity and both places. See [Engagement Endpoints](../api/engagement-endpoints.md).

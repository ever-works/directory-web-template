---
id: spec-068-blocked-account-writes
title: Spec 068 — Suspended and banned accounts cannot write content
sidebar_label: 068 Blocked account writes
---

# Feature spec — `068-blocked-account-writes`

> **Status:** in-progress · **Plan:** [`plan.md`](./plan.md) · **Tasks:** [`tasks.md`](./tasks.md)

## 1. Summary

An admin suspends or bans a user from the moderation screens. That sets `clientProfiles.status` to
`suspended` or `banned` (`suspendUser` / `banUser` in `apps/web/lib/db/queries/moderation.queries.ts`);
the user's session stays valid. The five routes in R1 therefore check the status themselves, after the
auth check, and answer **403** with `getBlockReasonMessage(status)` before any write. R6 adds item
restore and the public profile and portfolio writes; favorites, follows and sponsor ads stay open (§5,
Q-068a). The check lives in one helper, `apps/web/lib/utils/blocked-account.ts`:

- `blockedProfileResponse(profile)`: the 403 `NextResponse` for a suspended or banned profile, else
  `null`. For a route that has already loaded the client profile.
- `blockedAccountResponse(userId)`: loads the client profile (`getClientProfileByUserId`) and answers
  the same way. For a route that has only the session's user id.

The 403 body is `{ "success": false, "error": "<getBlockReasonMessage(status)>" }`, as `POST` comments,
votes and reports already answer.

## 2. Motivation

`docs/api/moderation-endpoints.md` says a suspended user "cannot create content" and a banned user is
"blocked from all actions". Only `POST /api/items/[slug]/comments`, `POST /api/items/[slug]/votes` and
`POST /api/reports` checked the status. After a suspension or ban the user, still signed in, could
rewrite their comments, change their ratings, and submit, bulk-import and edit items, which defeats the
moderation action (T-3048).

## 3. Requirements

- **R1.** These writes answer 403 for a suspended or banned account, and do not write:
  - `PUT /api/items/[slug]/comments/[commentId]` (edit a comment; `updateComment` is not called),
  - `PATCH /api/items/[slug]/comments/rating/[commentId]` (change a comment's rating;
    `updateCommentRatingForOwner` is not called),
  - `POST /api/client/items` (submit an item; `createAsClient` is not called),
  - `PUT /api/client/items/[id]` (edit an item; `updateAsClient` is not called),
  - `POST /api/client/items/import` (bulk import; `executeImport` is not called).
- **R2.** The check runs after the auth check (401 first) and before any write. The comment edit and the
  three client item routes check before reading the body; the rating route checks after its body
  validation, so a malformed body still answers 400 there. The two comment routes reuse the client
  profile they already load; the client item routes load it with `blockedAccountResponse`.
- **R3.** An `active` account writes as before. A user with no client profile is not blocked: the client
  item routes never required one, and only a profile row can carry a suspension or ban. Without a
  database (`DATABASE_URL` unset) there are no profiles, so `blockedAccountResponse` answers `null`
  without a query and the Git-backed item routes keep working as they did. A failing profile lookup
  fails the request (500), never lets it through.
- **R4.** Reading and removing one's own content stay allowed: `GET` routes and `DELETE` (a comment or an
  item) are unchanged, so a blocked user can still take their content down.
- **R5.** The status test and the message are the existing `isUserBlocked` and `getBlockReasonMessage`.
- **R6.** (Q-068a, T-3087.) Five more writes put content back on public pages and answer 403 for a
  suspended or banned account, with no write:
  - `POST /api/client/items/[id]/restore` (a restored approved item is back on the public listing;
    `restoreForUser` is not called and the caches are not cleared),
  - `PATCH /api/user/profile` (public profile fields and visibility; `updateClientProfile` is not called),
  - `PATCH /api/user/profile/location` (default location and its privacy; `updateClientProfile` is not
    called),
  - `POST /api/user/profile/portfolio` (add a portfolio project; `createPortfolioProject` is not called),
  - `PATCH /api/user/profile/portfolio/[id]` (edit a portfolio project; `updatePortfolioProject` is not
    called).

  The order is R2's: 401 first, then the check through `blockedAccountResponse(userId)`, then the body,
  the ownership read and the write, so a blocked account gets 403 even for a malformed body. The profile
  routes answer 401 for a session without a user id as well as one without a client profile id. R3
  applies unchanged: an active account or one with no profile row writes as before, no database means no
  lookup, and a failing lookup answers 500 with no write. Per route:
  - `GET /api/user/profile`, `GET /api/user/profile/location` and `GET /api/user/profile/portfolio`
    are reads and stay open.
  - `DELETE /api/user/profile/portfolio/[id]` only removes the user's own content, so it stays open
    (R4).
  - `POST` and `DELETE /api/user/profile/follow/[username]` and favorites stay open: they are private
    to the user and put nothing on a public page.

## 4. Tests

- Unit: `apps/web/lib/__tests__/blocked-account-writes.spec.ts` loads the five real routes and the real
  helper with the session, the database, the queries, the client item repository and the import service
  stubbed. For each write: 403 with the suspended and the banned message and no write, the write for an
  active account, and 401 when signed out. The client item writes still work with no client profile and,
  without a query, with no database; a failing profile lookup answers 500 with no write on all five;
  a suspended author can still delete a comment (204). `client-item-writes-cache.spec.ts` stubs the
  helper, as CI sets a `DATABASE_URL` with no database behind it.
- Unit (R6): `apps/web/lib/__tests__/blocked-account-profile-restore.spec.ts` loads the five real routes
  and the real helper with the session, the database, the queries and the item repository stubbed. For
  each: 403 with the suspended and the banned message and no write, the write for an active account and
  for a user with no profile row, 401 when signed out, and 500 with no write when the lookup fails. The
  profile and portfolio reads and `DELETE .../portfolio/[id]` still work for a suspended account. Without
  a database the helper skips its lookup, so the stubbed profile write still runs; the real write needs
  the database.

## 5. Out of scope

- Other writes a blocked account can still make: favorites, follows (private to the user, Q-068a
  resolved) and sponsor ads (their own billing spec).
- Ending the user's sessions on suspension or ban.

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
auth check, and answer **403** with `getBlockReasonMessage(status)` before any write (other writes are
still open, see §5 and Q-068a). The check lives in one helper, `apps/web/lib/utils/blocked-account.ts`:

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

## 4. Tests

- Unit: `apps/web/lib/__tests__/blocked-account-writes.spec.ts` loads the five real routes and the real
  helper with the session, the database, the queries, the client item repository and the import service
  stubbed. For each write: 403 with the suspended and the banned message and no write, the write for an
  active account, and 401 when signed out. The client item writes still work with no client profile and,
  without a query, with no database; a failing profile lookup answers 500 with no write on all five;
  a suspended author can still delete a comment (204). `client-item-writes-cache.spec.ts` stubs the
  helper, as CI sets a `DATABASE_URL` with no database behind it.

## 5. Out of scope

- Other writes a blocked account can still make: restoring a deleted item
  (`POST /api/client/items/[id]/restore`), the public profile and portfolio (`/api/user/profile/**`),
  favorites, follows and sponsor ads. See Q-068a.
- Ending the user's sessions on suspension or ban.

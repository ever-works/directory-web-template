---
id: tasks-069-agent-card-and-agent-search
title: Tasks 069 — A2A agent card and agent search
sidebar_label: 069 Tasks
---

# Tasks — `069-agent-card-and-agent-search`

> **Spec:** [`spec.md`](./spec.md) · **Plan:** [`plan.md`](./plan.md)

- [x] **T-001** `apps/web/lib/agent-access/types.ts`, `dataset.ts`: `DirectoryInfo.endpoints` gains `a2a`,
  `agent_card` and `search`, null when `mcpEnabled` is false (R1).
- [x] **T-002** `apps/web/lib/agent-access/a2a.ts`: `buildAgentCard` (one card for A2A 1.0 and 0.3, three
  skills) and the routes `/.well-known/agent-card.json` and `/.well-known/agent.json` (R2).
- [x] **T-003** `apps/web/lib/agent-access/a2a.ts`: `handleA2aRequest`, the stateless JSON-RPC agent at
  `/a2a` (`SendMessage` / `message/send`, search, list, get, the A2A error codes) and `app/a2a/route.ts`;
  `proxy.ts` excludes `/a2a`, `robots.ts` allows it (R3, R6).
- [x] **T-004** `apps/web/lib/agent-access/agent-search.ts`: `handleAgentSearchRequest` and
  `app/.well-known/search/route.ts` (R4); `buildAgentSearchMeta` and the four `agent:*` meta tags in
  `app/[locale]/layout.tsx` (R5).
- [x] **T-005** `openapi.ts` (`GET /.well-known/search`, `POST /a2a`) and `discovery.ts` (llms.txt lines)
  (R6).
- [x] **T-006** Unit specs `lib/agent-access/__tests__/a2a.spec.ts`, `agent-search.spec.ts`, the endpoint
  cases in `dataset.spec.ts` and `discovery.spec.ts`; e2e blocks in
  `apps/web-e2e/tests/api/agent-access.spec.ts` (AC1-AC5).
- [x] **T-007** Review of #1276 (cubic, CodeRabbit), R3-R5: `"jsonrpc": "2.0"` required; `"id": null` is a
  request, not a notification; a named `A2A-Version` must match the send method (`-32601`); a message
  with a `taskId` is `-32001`; the `get_item` data part is the `ItemDetail` itself; a query with no letter
  or digit matches nothing (search and A2A); echoed caller text is Markdown-escaped; the search imports
  the Read API's CORS, preflight and `Cache-Control` from `http.ts`; OpenAPI documents the `/a2a` 202,
  the conditional JSON part and the 500-character cut of `q` (no `maxLength`); the layout and
  `server.ts` read `company_name` / `items_name` with `text()`.
- [x] **T-008** The minimal template added the same agent endpoints in
  ever-works/directory-web-minimal-template#91.
- [ ] **T-009** Verify on a deployed site: the agent-readiness scan's checks
  (`/.well-known/agent-card.json`, `/.well-known/agent.json`, `/.well-known/search`,
  `<meta name="agent:endpoint">`).
- [x] **T-010** Identify hosted search results by release, suppress unapproved details and disable
  caching for every hosted response. Test rotation, withdrawal, HEAD and invalid requests.
- [x] **T-011** Check the release in both A2A message formats, including text-only output, empty
  pages, help, missing items and withdrawal.
- [x] **T-012** Verify hosted discovery, release rotation and withdrawal against the HTTP routes
  with Playwright, including invalid requests that never reach the manifest.

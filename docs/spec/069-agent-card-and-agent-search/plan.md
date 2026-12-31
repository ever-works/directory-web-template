---
id: spec-069-agent-card-and-agent-search-plan
title: Spec 069 — Plan
sidebar_label: 069 Plan
---

# Plan — `069-agent-card-and-agent-search`

## Architecture

```text
apps/web/lib/agent-access/          framework-free, unit-tested (tsx --test)
  a2a.ts           buildAgentCard(info), handleA2aRequest(Request, loadDataset): Response
  agent-search.ts  buildAgentSearchMeta(), handleAgentSearchRequest(Request, loadDataset): Response,
                   renderAgentSearchMarkdown() (also the text part of an A2A search reply)
  types.ts         DirectoryEndpoints + a2a, agent_card, search
  dataset.ts       buildDirectoryInfo() fills them (null when mcpEnabled is false)
  openapi.ts       GET /.well-known/search, POST /a2a
  discovery.ts     llms.txt lines

apps/web/app/a2a/route.ts                          POST/GET/OPTIONS -> handleA2aRequest
apps/web/app/.well-known/agent-card.json/route.ts  buildAgentCard (404 when null)
apps/web/app/.well-known/agent.json/route.ts       same card, earlier path
apps/web/app/.well-known/search/route.ts           GET/HEAD/OPTIONS -> handleAgentSearchRequest
apps/web/app/[locale]/layout.tsx                   <meta name="agent:*"> on every page
apps/web/proxy.ts                                  matcher excludes /a2a
apps/web/app/robots.ts                             Allow: /a2a
```

- **One card for two protocol lines.** A2A 1.0 moved the endpoint into `supportedInterfaces`
  (with a per-interface `protocolVersion`) and dropped the top-level `url` / `preferredTransport` /
  `protocolVersion` of 0.3. The card carries both: 1.0 clients read `supportedInterfaces` (1.0 first,
  0.3 second, same URL), 0.3 clients read the top-level fields. Both specs say implementations should
  ignore fields they do not know.
- **Reply shape follows the method.** `SendMessage` is the 1.0 method and gets the 1.0 response
  (`{ message }`, `ROLE_AGENT`, parts without `kind`); `message/send` is the 0.3 method and gets the
  0.3 response. A version the request names (`A2A-Version` header or query parameter) must be the
  method's line, else `-32601`, so no client gets a shape it did not ask for; with no version named the
  method decides, so a 1.0 client that forgets the header still works.
- **No SDK, no state.** Like `/mcp`: a few hundred lines over the same `AgentDataset`, every reply a
  direct Message, so there is no task store. Runtime Node.js, `dynamic = 'force-dynamic'`.
- **Search for agents.** The `/.well-known/search` + `agent:*` meta convention comes from
  Cloudflare's Search for Agents (Markdown answer, `q` parameter, `GET`). Here the directory answers
  it itself from `searchSummaries`, so it works on any host; a site that turns on Cloudflare's own
  feature gets Cloudflare's answer at the edge instead.
- **Routing.** `/.well-known/*` contains a dot, so the i18n proxy already skips it; `/a2a` needs the
  `a2a$` exclusion, as `/mcp` does.
- **One HTTP policy.** `/.well-known/search` imports the Read API's CORS headers, preflight and
  `Cache-Control` from `http.ts` instead of copying them, so a change there applies to every agent URL.

## Constitution Check

- [x] **I — Plugin-First** — core agent routes over the core content cache, next to the Spec 062 Read
  API and `/mcp`; the handlers are framework-free (`Request` → `Response`) so they can move to a
  package with the rest of `lib/agent-access/` (Q-062e). No plugin slot is needed.
- [x] **II — TypeScript Everywhere** — all new source is TypeScript.
- [x] **III — Spec Before Code** — this spec, plan and [tasks](./tasks.md).
- [x] **IV — Documentation First-Class** — spec, plan, tasks, index row, `docs/log.md`,
  `docs/features/agent-access.md`.
- [x] **V — Performance Budget** — no client JS: four `<meta>` tags in the server-rendered `<head>`.
  The agent routes read the memoised dataset only and touch no database.
- [x] **VI — Latest Stable Frameworks** — no framework change.
- [x] **VII — Reuse Before Build** — no new dependency (no A2A SDK); the ranking, dataset and HTTP
  helpers of Spec 062 are reused.
- [x] **VIII — No Removal Without Migration** — additive: three nullable `endpoints` fields, new routes;
  nothing removed or renamed.
- [x] **IX — Test Coverage Bar** — unit specs `a2a.spec.ts`, `agent-search.spec.ts` (and the OpenAPI
  and llms.txt cases in `discovery.spec.ts`), e2e blocks in `apps/web-e2e/tests/api/agent-access.spec.ts`.
- [x] **X — Modular Packages** — no package changes.

Exceptions: none.

## Hosted search

Pass the operator's hosted setting to the handler before parsing the request so early returns
can disable caching without a dataset read. Require the publication identifier from the loaded
manifest before rendering. Keep the local Markdown and cache behavior when both settings are absent.

Apply the same release label to both A2A message formats before choosing their response shape.
Keep the JSON field conditional on the requested output mode and suppress local metadata in help.

## Hosted HTTP fixture

Use a dedicated Playwright API project with two loopback origins. Start the web server with the
hosted settings and serve synthetic publications from a temporary manifest server. Run one project
and one worker so the publication state belongs to this test. No account or model is required.

## Verification

- `pnpm --filter @ever-works/web test:unit` (the agent-access specs: 113 tests after the review).
- `apps/web-e2e/tests/api/agent-access.spec.ts` against a running site.
- On a deployed site: the scan's checks (`/.well-known/agent-card.json`, `/.well-known/agent.json`,
  `/.well-known/search`, `<meta name="agent:endpoint">`).

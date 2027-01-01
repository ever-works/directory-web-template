---
id: spec-069-agent-card-and-agent-search
title: Spec 069 — A2A agent card and agent search
sidebar_label: 069 A2A agent and agent search
---

# Feature spec — `069-agent-card-and-agent-search`

> **Status:** in-progress (code, unit tests and e2e specs in the PR; not yet verified on a live site)

## 1. Summary

Every directory built from this template also answers the two agent conventions that Spec 062 left
out: an **A2A (Agent2Agent) agent** with its Agent Card at `/.well-known/agent-card.json` (and the
earlier `/.well-known/agent.json`), and a **site search for agents** at `/.well-known/search?q=…`,
advertised on every page by `<meta name="agent:instructions|agent:endpoint|agent:method|agent:documentation">`.
Both answer from the same content and ranking as the Read API and the MCP server. Part of Agent Access
Contract v1. The minimal Astro template added the same agent endpoints in
ever-works/directory-web-minimal-template#91.

## 2. Motivation

A 2026-12 agent-readiness scan of mcpserver.ever.works (built from this template) scored 64/100 and
listed what was missing: no A2A agent card at either well-known path, and (optional) no agent search
endpoint at `/.well-known/search` and no `agent:endpoint` meta tag. The directory already had all the
data and a search ranking (MCP `search_items`); it just did not speak these two conventions.

A static card that pointed at no A2A endpoint would be false: the A2A spec requires an agent to serve
at least one of its transports at the interface URL. So the card comes with a real, minimal A2A agent.

## 3. Goals

- G1. `/.well-known/agent-card.json` and `/.well-known/agent.json` serve a valid A2A Agent Card that
  both A2A 1.0 and 0.3 clients can read.
- G2. `/a2a` is a working A2A JSON-RPC endpoint: a text message is a search query, a data part can ask
  for one item or a category listing; the reply is a direct Message (Markdown text part + JSON data part).
- G3. `/.well-known/search?q=` answers the best matches in Markdown, and every HTML page carries the
  four `agent:*` meta tags pointing at it.
- G4. `directory.json`, `openapi.json` and `llms.txt` name the new endpoints.

## 4. Non-Goals

- No streaming (SSE), tasks, push notifications, extended card or authentication on `/a2a`.
- No gRPC or HTTP+JSON A2A binding (JSON-RPC only).
- No `QUERY`-method form of `/.well-known/search` (Next.js route handlers take only the standard
  methods); `GET` is what the meta tags advertise.
- No DNS changes (the scan's DMARC finding is a DNS record, outside the template).

## 5. Requirements

- R1. **Endpoints.** `DirectoryInfo.endpoints` gains `a2a` (`<base>/a2a`), `agent_card`
  (`<base>/.well-known/agent-card.json`) and `search` (`<base>/.well-known/search?q={query}`, a URL
  template). All three are `null` on a deployment with no server runtime (`mcpEnabled: false`, the
  minimal template's static mode), like `mcp`.
- R2. **Agent Card** (`buildAgentCard`, `lib/agent-access/a2a.ts`), `null` (route answers 404) without `a2a`:
  - A2A 1.0: `name`, `description`, `version`, `supportedInterfaces` = one `JSONRPC` entry per served
    protocol version on the same URL, `1.0` first (the preferred one), then `0.3`;
    `capabilities` `{ streaming: false, pushNotifications: false, extendedAgentCard: false }`;
    `defaultInputModes` `text/plain`, `application/json`; `defaultOutputModes` `text/markdown`,
    `application/json`; `provider` (the directory's name and URL); `documentationUrl` (llms.txt).
  - A2A 0.3 fields on the same object: `protocolVersion: "0.3.0"`, `url`, `preferredTransport: "JSONRPC"`.
  - `skills`: `search_items`, `list_items`, `get_item` (the MCP tool names), each with `id`, `name`,
    `description`, `tags`, `examples`, `inputModes`, `outputModes`. No `securitySchemes` (public).
  - Served as `application/json` with open CORS and `public, max-age=300, s-maxage=900`.
- R3. **`/a2a`** (`handleA2aRequest`), JSON-RPC 2.0 over POST, stateless:
  - `A2A-Version` header, else the `A2A-Version` query parameter: `1.0` and `0.3` are served (a patch
    is tolerated); empty or absent means `0.3` (A2A 1.0 §3.6.2); another value is error `-32009`.
    Each protocol line has one send method: when the request names a version, a send method of the
    other line (`message/send` with `1.0`, `SendMessage` with `0.3`) is `-32601`, so a client never gets
    a reply shape of a version it did not ask for. With no version named, the method decides (a 1.0
    client that leaves the header out still gets the 1.0 reply).
  - `SendMessage` (1.0) answers `{ message }`, the Message with `role: "ROLE_AGENT"` and parts
    `{ text, mediaType: "text/markdown" }`, `{ data, mediaType: "application/json" }`.
    `message/send` (0.3) answers the Message itself: `kind: "message"`, `role: "agent"`, parts
    `{ kind: "text", text }`, `{ kind: "data", data }`. The request's `contextId` is echoed;
    `messageId` is a new UUID; `metadata.skill` names the skill that ran. A message that names a
    `taskId` (non-empty string) refers to a task this stateless agent cannot have: `-32001`
    (TaskNotFound, A2A 1.0 §3.4.2); a `taskId` that is not a string is `-32602`.
  - Skill choice: a data part `{ "skill": … }` wins; else `{ "slug" }` → `get_item`; a query (data
    `query` or the text parts) → `search_items` (data `category` / `tag` filter, `limit` 1-50, default
    10; a query with no letter or digit matches nothing, as in R4); no query but `category` / `tag` /
    `featured: true` → `list_items` (`offset`, `limit` 1-100, default 25, featured first). An empty
    message gets a short help reply. An unknown slug is a reply with `data.error: "not_found"`, not a
    JSON-RPC error. Caller text echoed in the Markdown (query, category, tag, slug) is escaped.
  - The data part is the same result object as the MCP tool (for `get_item`, the `ItemDetail` itself;
    for local catalogs its JSON URL is in the Markdown part); it is left out when `configuration.acceptedOutputModes`
    lists no JSON type.
  - Both A2A versions identify hosted publications with one `work_si_release` line in the text
    and the same field on the JSON result when requested. This includes help, empty lists and missing
    items. Hosted help omits independent catalog links. A failed read returns a generic JSON-RPC
    error without exposing upstream details. All responses disable caching.
  - `SendStreamingMessage` / `message/stream` and `ListTasks` → `-32004`; `GetTask`, `CancelTask`,
    `SubscribeToTask` and their 0.3 names → `-32001`; push-notification config methods → `-32003`;
    `GetExtendedAgentCard` / `agent/getAuthenticatedExtendedCard` → `-32007`; others → `-32601`;
    missing `params.message` → `-32602`. Invalid JSON → `-32700` (400), batch or bad envelope (no
    `"jsonrpc": "2.0"`, an `id` that is not a string, number or null) → `-32600` (400). A message
    without an `id` member is a notification → 202, empty body; `"id": null` is a request and gets its
    response (JSON-RPC 2.0 §4.1). `GET` → 405 (`Allow: POST, OPTIONS`),
    `OPTIONS` → 204. CORS `*` (headers include `A2A-Version`), `Cache-Control: no-store`.
- R4. **`/.well-known/search`** (`handleAgentSearchRequest`, `lib/agent-access/agent-search.ts`):
  `q` (or `query`, at most 500 characters used; longer text is cut, not refused) is required, else 400
  with usage; `limit` 1-50, default 10. A query with no letter or digit (`-`, `?`) has no token to rank
  by and gets the no-match answer, not every item unranked. 200 `text/markdown; charset=utf-8`: `# Search results for: "<q>"`, a line with the match
  count, then per hit `## n. [Name](page url)`, the description, website, categories, tags and the
  item's `.md` mirror and JSON URLs; a no-match answer says so. The echoed query escapes `\`, `[`, `]`,
  `<`, `>` and `"`, so it cannot form a link or a tag. Ranking = `searchSummaries` (MCP
  `search_items`). `HEAD` has no body; `OPTIONS` → 204; other methods → 405. Open CORS and the CDN
  cache header of the Read API (`AGENT_CORS_HEADERS`, `AGENT_CACHE_CONTROL` in `http.ts`, imported,
  not copied): `s-maxage=900`, the freshness every Read API document already has; 4xx answers 60 s.
  These cache times and additional item links apply to local catalogs only.
  In hosted mode every search response uses `Cache-Control: no-store`, including errors, preflight
  and empty results. A successful response identifies the publication in `X-Work-SI-Release` and
  the Markdown `work_si_release` line. HEAD carries the same headers without a body. Each result
  uses the approved title, description and public page link. Omit links to independently published
  metadata. An unavailable or missing publication returns 503 without loading the local catalog.
  Advertise the search, A2A and Agent Card URLs only when the agent routes are enabled. Construct
  them from the approved publication origin. Hosted cards describe public fields only. An unavailable
  publication returns 503 for card discovery and cannot produce a stale Agent Card.
- R5. **Meta tags.** `app/[locale]/layout.tsx` renders `agent:instructions`, `agent:endpoint`
  (`<base>/.well-known/search?q={query}`), `agent:method` (`GET`) and `agent:documentation`
  (`<base>/llms.txt`) on every page (`buildAgentSearchMeta`). The directory name and items name come
  from `works.yml` through `text()` (a number reads as its digits, another non-string as empty), so a
  mistyped value cannot throw in the layout of every page.
- R6. **Discovery.** `openapi.json` gains `GET /.well-known/search` and `POST /a2a` (tag `Agents`);
  `llms.txt` lists the agent search and the A2A agent; `robots.txt` allows `/a2a`; `proxy.ts` excludes
  `/a2a` from the i18n matcher (like `/mcp`).

## 6. Acceptance Criteria

- AC1. `GET /.well-known/agent-card.json` and `/.well-known/agent.json` answer 200 JSON with
  `supportedInterfaces` versions `["1.0", "0.3"]`, `url` ending in `/a2a` and the three skills.
- AC2. `POST /a2a` `SendMessage` with `A2A-Version: 1.0` and a text part answers `result.message`
  with a Markdown search answer and a data part; `message/send` answers a `kind: "message"` result;
  `message/stream` is `-32004`.
- AC3. `GET /.well-known/search?q=a` answers 200 `text/markdown`; without `q` it is 400.
- AC4. The home page HTML carries the four `agent:*` meta tags.
- AC5. Unit tests (`lib/agent-access/__tests__/a2a.spec.ts`, `agent-search.spec.ts`) and the e2e
  spec `apps/web-e2e/tests/api/agent-access.spec.ts` pass.
- AC6. Hosted searches follow a release change or withdrawal on the next request. Verify both
  empty and matching results, HEAD, invalid requests and failure responses. Local caching still works.
- AC7. Exercise the hosted HTTP route in Playwright. Check both card aliases, the published
  endpoints, the empty-query cache header, rotation to an empty release and withdrawal.
  An empty query must return 400 before contacting the manifest service. The hosted help shows
  a slug data part for an exact match. An unavailable search returns a Markdown error body.
  Run `pnpm --filter @ever-works/web-e2e test:e2e:hosted` to exercise this project.

## 7. Open questions

- None. Ranking and data follow Spec 062.

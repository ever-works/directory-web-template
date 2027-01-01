---
id: agent-access
title: AI Agent Access (Read API and MCP)
sidebar_label: AI Agent Access
---

# AI Agent Access (Read API and MCP)

Every directory built from this template can be used by AI agents (ChatGPT, Claude, Perplexity,
Gemini, coding agents, any MCP client) without scraping HTML and without an account. Nothing to
configure: the endpoints below are on by default, read-only and built from the same content the pages
show. They follow **Agent Access Contract v1**, shared with the Ever Works minimal template, so an
agent that knows one Ever Works directory knows them all. Specs:
[062](../spec/062-agent-access-seo/spec.md) (Read API, MCP) and
[069](../spec/069-agent-card-and-agent-search/spec.md) (A2A agent, agent search).

## Connect an MCP client

The MCP endpoint is `https://<your-directory>/mcp` (Streamable HTTP, stateless, no authentication).

```json
{
  "mcpServers": {
    "my-directory": { "type": "http", "url": "https://<your-directory>/mcp" }
  }
}
```

That is the `mcpServers` format: a project `.mcp.json`, Cursor's `.cursor/mcp.json`, Windsurf and other
clients that take a remote (HTTP) server in their configuration file.

- VS Code: `.vscode/mcp.json` uses a `servers` key, not `mcpServers`:
  `{ "servers": { "my-directory": { "type": "http", "url": "https://<your-directory>/mcp" } } }`.
- Claude Code: `claude mcp add --transport http my-directory https://<your-directory>/mcp`.
- Claude (desktop and web): Settings > Connectors > Add custom connector, with the URL above. The Claude Desktop
  configuration file only launches local servers.

`/llms.txt` on every directory prints these instructions with the real URL.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `get_directory_info` | — | name, description, counts, endpoint URLs |
| `search_items` | `query`, `category?`, `tag?`, `limit?` (1-50, 10) | `{ query, total, items }`, best match first |
| `list_items` | `category?`, `tag?`, `featured?`, `sort?`, `offset?`, `limit?` (1-100, 25) | `{ total, offset, limit, items }` |
| `get_item` | `slug` | full details, Markdown body, related slugs |
| `list_categories` | — | `{ total, categories }` with item counts |
| `list_tags` | `limit?` | `{ total, tags }`, most used first |

`category` / `tag` accept an id, a display name or a slug. `sort`: `featured` (default: featured
first, then A-Z), `name-asc`, `name-desc`, `date-desc`, `date-asc`.

## A2A agent

Agents that speak [A2A](https://a2a-protocol.org) find the Agent Card at
`/.well-known/agent-card.json` (also `/.well-known/agent.json`). It declares one JSON-RPC endpoint,
`https://<your-directory>/a2a`, for A2A 1.0 (`supportedInterfaces`) and 0.3 (`url`,
`preferredTransport`). No authentication, no streaming, no tasks: every answer is a direct message.

```bash
curl -s https://<your-directory>/a2a -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' -d '{
  "jsonrpc": "2.0", "id": 1, "method": "SendMessage",
  "params": { "message": { "messageId": "1", "role": "ROLE_USER", "parts": [{ "text": "open source" }] } }
}'
```

A text part is a search query. A data part can ask for more: `{ "slug": "<slug>" }` for one item,
`{ "category": "<id or name>" }` (or `tag`, `featured: true`) to browse. The reply has a Markdown text
part and a JSON data part (the same result as the MCP tool: for one item, the `ItemDetail` itself),
left out when `configuration.acceptedOutputModes` names no JSON type. A2A 0.3 clients send
`message/send` (no `A2A-Version` header needed) and get the 0.3 message shape. A request that names a
version must use that version's method (`SendMessage` for `1.0`, `message/send` for `0.3`), else
`-32601`. The agent keeps no tasks: a message with a `taskId` gets TaskNotFound (`-32001`).

Both A2A versions identify hosted publications with one `work_si_release` line in the text
and the same field on the JSON result when requested. This includes help, empty lists and missing
items. Hosted help omits independent catalog links. A failed read returns a generic JSON-RPC
error without exposing upstream details. All responses disable caching.

## Agent search

`GET /.well-known/search?q=<query>` (optional `limit`, 1-50) answers the best matches as Markdown:
with a public page link for each result. The search uses the first 500 characters of `q`. A query
with no letter or digit matches nothing. Local results include the website, categories, tags and JSON
link and follow the Read API cache policy.

With hosted discovery enabled, search uses the current approved publication. A successful response
names it in `X-Work-SI-Release` and in the Markdown `work_si_release` line, even with no matches.
HEAD returns only headers. Results include the approved title, description and page link. All hosted
search responses carry `Cache-Control: no-store`. An unavailable publication returns 503. Bypass
shared caches for this route and purge previous entries when switching modes.

When agent routes are enabled, `/data/directory.json` lists the A2A, Agent Card and search URLs.
To check the hosted HTTP contract locally, run
`pnpm --filter @ever-works/web-e2e exec playwright test -c playwright.hosted-search.config.ts`.
The test uses loopback ports 39101 and 39102 and a temporary synthetic publication.

Every page advertises the endpoint in `<head>` as follows.

```html
<meta name="agent:instructions" content="Use this search API to find … Results are returned in Markdown. …" />
<meta name="agent:endpoint" content="https://<your-directory>/.well-known/search?q={query}" />
<meta name="agent:method" content="GET" />
<meta name="agent:documentation" content="https://<your-directory>/llms.txt" />
```

## Read API (JSON)

| URL | Content |
| --- | --- |
| `/data/directory.json` | directory name, description, counts, endpoints |
| `/data/items.json` | every item (summary fields) |
| `/data/items/<slug>.json` | one item with its Markdown body and related items |
| `/data/categories.json` | categories with item counts |
| `/data/tags.json` | tags with item counts |
| `/data/openapi.json` | OpenAPI 3.1 description of the above and `/mcp` (import it as a ChatGPT Action) |

All allow cross-origin reads with `Access-Control-Allow-Origin: *`. The local catalog uses
`Cache-Control: public, max-age=300, s-maxage=900`. Hosted JSON reads use `Cache-Control: no-store`.
The older `/items.json` keeps its own shape for existing integrations.

## Discovery

- `/llms.txt` — what the directory is and how to query it ([llmstxt.org](https://llmstxt.org)),
  `/llms-full.txt` — the whole directory as Markdown, and a `.md` twin of every public page.
- `/.well-known/mcp.json` — MCP server card; `/.well-known/api-catalog` — RFC 9727 API catalog.
- `/.well-known/agent-card.json` (and `/.well-known/agent.json`) — A2A Agent Card;
  `/.well-known/search` — agent search (Markdown).
- Every page's `<head>` links `/data/items.json`, `/data/openapi.json` and `/llms.txt`, and carries the
  `agent:*` meta tags of the agent search.
- `robots.txt` allows all crawlers, AI crawlers included, on these URLs (`/a2a` too) (`AI_CRAWLERS` env var to
  change the AI-crawler stance, see [SEO](seo.md)).

## What is published

Only what the pages already show: items, categories, tags and the directory description. The data
repository URL (`data_repository`) is published only when the site reads it without a GitHub token
(a token means the repository may be private).

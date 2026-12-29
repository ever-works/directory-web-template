---
id: ai-chat
title: AI Chat for Directory Visitors
sidebar_label: AI Chat
sidebar_position: 33
---

# AI Chat for Directory Visitors

A conversational assistant that helps visitors browse the directory,
search, submit, and get support — and gives signed-in members an
account-aware assistant that can answer "what did I submit last
week?", surface their favourites, and guide them through completing
their profile.

> **Status:** Shipped. Chat is enabled by default. The native template provider requires
> `AI_CHAT_API_KEY`. Work SI and custom connections use a public visitor endpoint instead.
> **Spec:** [`docs/spec/023-ai-chat/`](https://github.com/ever-works/directory-web-template/blob/develop/docs/spec/023-ai-chat/spec.md)
> **Jira:** [EW-132](https://evertech.atlassian.net/browse/EW-132)

## What it does

When enabled, chat is available from every public directory header and in the layout you select. Visitors can

- **Browse and search** items conversationally ("show me popular
  open-source tools tagged with billing").
- **Get help** with submission, sign-in, and pricing flows — without
  a human in the loop.
- **Navigate** — the chat can take them to a specific item,
  category, tag, or the submission form.
- **(Signed-in, template provider only)** ask about their own submissions, favourites,
  and profile.

The built-in provider uses the [Vercel AI SDK](https://ai-sdk.dev/) and
streams completions from any OpenAI-compatible provider. OpenRouter
is the default, but you can point it at OpenAI, Anthropic-via-OpenRouter,
Groq, Together, or any other OpenAI-shaped endpoint.

## Architecture (one-liner per layer)

| Layer                    | Path                                            | What it does                                     |
| ------------------------ | ----------------------------------------------- | ------------------------------------------------ |
| Plugin (config + schema) | `packages/plugin-ai-chat/src/config.ts`         | Zod schema for the `aiChat` block in `works.yml` |
| Plugin (tools)           | `packages/plugin-ai-chat/src/tools/`            | 8 directory-aware tool definitions               |
| Plugin (agent)           | `packages/plugin-ai-chat/src/agent.ts`          | `runAgent()` — `streamText` + tool-set filter    |
| Plugin (prompts)         | `packages/plugin-ai-chat/src/prompts/index.ts`  | System-prompt builder + sanitiser                |
| App (route)              | `apps/web/app/api/chat/route.ts`                | Session, rate-limit, provider, dispatch          |
| App (DI seam)            | `apps/web/lib/services/chat-context.service.ts` | Wires `AiChatToolContext` to repos + Git-CMS     |
| App (persistence)        | `apps/web/lib/repositories/chat.repository.ts`  | Opt-in conversation history (Drizzle)            |
| App (UI)                 | `apps/web/components/ai/`                       | Shared launcher, conversation and canvas       |
| App (mount)              | `apps/web/components/ai/AiChatMount.tsx`        | Server-gates by `aiChat.enabled`                 |

## Enabling it

Choose a connection in the top-level `aiChat` block in `.works/works.yml`. Placement is independent of the connection. Set `enabled: false` to turn chat off.

### Work SI or a custom visitor service

Use the public endpoint issued for this Work. Select `work-si` for Work SI or `custom` for a service implementing the same contract. This example assumes a same-origin route provided by the operator.

```yaml
aiChat:
    enabled: true
    position: canvas
    connection: work-si
    endpoint: /api/work-si/ask
```

The endpoint must be a public HTTPS URL or a route starting with a single slash. Limit it to 2,048 characters and free of user information, secrets, whitespace, backslashes, query strings and fragments. The template does not create that route. For a different origin, enable CORS for the directory origin, POST and the JSON content type. Supply rate limits, public-only data access and any upstream credentials on the service. Never put a provider API key or an administrator URL in this setting.

The browser sends a JSON POST only when a visitor asks a question. The first request contains just `question` and `locale`. A follow-up includes the last opaque `cursor` if present. No browser credentials, referrer, account ID, private transcript or current page are sent. The directory server never fetches this address. For example, a service could reply with

```json
{
    "answer": "Here is one time tracker.",
    "cursor": "opaque-turn-id",
    "canvas": {
        "type": "list",
        "title": "Time trackers",
        "items": [{ "title": "Clockify", "description": "Track project hours", "path": "/item/clockify" }]
    }
}
```

Only `answer` is required. The template displays plain text up to 32,000 characters and keeps an optional cursor of at most 4,096 characters in memory. Lists show up to 20 cards. Descriptions and paths are optional. To open a directory item directly, return `"canvas": { "type": "page", "path": "/item/clockify" }`. Only public item paths with a valid slug are eligible for previews. Other destinations are ignored.

These modes treat every visitor as anonymous, even after sign-in. They disable the native `/api/chat` route, account tools and local history persistence. A missing or invalid endpoint or a disabled anonymous persona hides the chat. The service controls its own data retention.

### Built-in template provider

Omit `connection` or use `connection: template` to keep the existing provider setup. The remaining setup steps apply to this mode only.

### 1. (Optional) Tune the `aiChat` block in your `works.yml`

```yaml
aiChat:
    enabled: true # default; set false to hide the launcher entirely
    position: floating # See the placement table below
    provider: openrouter
    model: meta-llama/llama-3.3-70b-instruct:free
    defaultLocale: en
    persist: false # set true to store member conversations
    anonymous:
        enabled: true
        scenarios: [browse, search, submit, pricing, login-help, support]
    authenticated:
        enabled: true
        scenarios: [browse, search, submit, pricing, my-submissions, my-favourites, my-profile, navigate, support]
```

You only need to add this block to override a default. To turn the
chat off, set `aiChat.enabled: false`. The schema lives at
[`packages/plugin-ai-chat/src/config.ts`](https://github.com/ever-works/directory-web-template/blob/develop/packages/plugin-ai-chat/src/config.ts).

### 2. Set the template API key (required)

The chat needs a server-side OpenAI-compatible API key. Add to
`apps/web/.env.local`:

```bash
# Required to activate the chat (launcher is hidden until set)
AI_CHAT_API_KEY=sk-or-v1-…

# Optional overrides — defaults shown
# AI_CHAT_BASE_URL=https://openrouter.ai/api/v1
# AI_CHAT_PROVIDER=openrouter
# AI_CHAT_MODEL=meta-llama/llama-3.3-70b-instruct:free
# AI_CHAT_RATE_LIMIT_ANON=20        # requests per 60s, anonymous
# AI_CHAT_RATE_LIMIT_AUTH=60        # requests per 60s, authenticated
```

The key is server-only — it is never sent to the browser. If the key
is missing while `aiChat.enabled: true`, `/api/chat` returns `503`
with `{ "error": "provider-not-configured" }` so you'll see a clear
runtime error rather than a silent failure.

### 3. (Optional) enable persistence

Set `aiChat.persist: true` to store **signed-in** visitors'
conversations in the `chat_conversations` / `chat_messages` Drizzle
tables. Anonymous chats are never persisted regardless. Run
`pnpm db:migrate` once after upgrading — the tables ship in migration
`0035_skinny_komodo.sql`.

### 4. Restart and verify

```bash
pnpm dev
```

Open the directory in a browser — a circular chat button appears in
the bottom-right (bottom-left in RTL locales). Click it, type a
question, and you should see a streaming reply.

## Configuration reference

### `aiChat.enabled` (boolean, default `true`)

Set this to `false` to hide the launcher and chat commands and return 404 from chat pages and the chat API. In template mode the public interface also stays hidden without a provider key.

### `aiChat.position`

Choose one default in the top-level `aiChat` block in `.works/works.yml`. Set `enabled: false` to disable every chat surface and the chat API. Keep provider credentials in server environment variables.

| Value | What visitors see |
| --- | --- |
| `sidebar-left` | Chat, then the existing listing with its optional categories, then the page content. |
| `sidebar-right` | The existing listing and its optional categories, then chat on the right. |
| `floating-left` or `floating-right` | A button in the selected lower corner opens a dismissible dialog. |
| `page` | A header button opens the full conversation at `/chat`. |
| `canvas` | A header button opens `/chat/canvas` with chat on the left and a workspace on the right. |
| `floating` (default) | The original corner button follows the language direction. |
| `sidebar` | Alias for `sidebar-right`. |
| `hero-takeover` | Preserves its existing floating fallback. |

On screens narrower than 1280 px, a sidebar becomes a corner button. Below 768 px the canvas uses separate chat and preview controls. Existing listing layouts still decide whether the category list appears.

Open **Search** from the sticky header or press **Ctrl+K** or **Cmd+K**. Type an item name, use the arrow keys and Enter, or choose a navigation command. Escape closes the palette. Search stays available when chat is disabled or the provider key is missing. When chat is available, choose **Open chat**, **Full-page chat** or **Chat with canvas** from any public directory page. Choosing **Ask** copies the query to the composer for review. Only sending it starts a chat request.

The canvas turns public `searchItems` results into links. Asking to open a specific item lets `getItemDetails` display its actual directory page in the right pane. The app builds the route from the returned item slug. It accepts no model-provided URLs or HTML. The provider must support tool calls for automatic previews. The conversation and draft stay in memory while switching views within a locale. A reload starts a fresh UI session.

### `aiChat.provider`, `aiChat.model`

String labels passed to `@ai-sdk/openai-compatible.createOpenAICompatible`.
Override per-deployment via `AI_CHAT_PROVIDER` / `AI_CHAT_MODEL` env
vars.

### `aiChat.defaultLocale` (BCP-47 string, default `'en'`)

The locale the chat uses when the visitor's locale isn't passed
explicitly. Should match one of the locales in your `next-intl`
config.

### `aiChat.persist` (boolean, default `false`)

When `true` AND the visitor is signed in, conversations are stored
in Drizzle so they can be resumed across sessions. Anonymous
conversations never persist.

### `aiChat.anonymous` / `aiChat.authenticated`

Each has an `enabled` (boolean) and a `scenarios` (string array).
Scenarios filter which tools the model can call and which welcome
chips render.

Anonymous scenarios (all default):

- `browse`, `search`, `submit`, `pricing`, `login-help`, `support`

Additional scenarios unlocked when authenticated:

- `my-submissions`, `my-favourites`, `my-profile`, `navigate`

A visitor can never invoke a scenario outside the persona's allow
list — the route enforces it with a 403 and the agent filters tools
to match.

## Tools

The plugin ships eight tools the model can call. Each is bound to a
real Ever Works data source via the `AiChatToolContext` interface:

| Tool             | Anonymous? | Wires to                                                   |
| ---------------- | ---------- | ---------------------------------------------------------- |
| `searchItems`    | ✅         | `getCachedItems()` + in-memory scoring                     |
| `getItemDetails` | ✅         | `getCachedItem()`                                          |
| `listCategories` | ✅         | Derived from `getCachedItems()`                            |
| `listTags`       | ✅         | Derived from `getCachedItems()`                            |
| `navigate`       | ✅         | Returns `{ path, locale }` for client-side `router.push()` |
| `mySubmissions`  | 🔒         | `ClientItemRepository.findByUserPaginated()`               |
| `myFavourites`   | 🔒         | `favorite.repository.ts → listUserFavorites()`             |
| `myProfile`      | 🔒         | Session + `getStatsByUser()` + `countUserFavorites()`      |

Authenticated tools return an `authentication-required` error shape
when called without a session — the model is instructed to surface a
sign-in CTA in that case.

## Rate limits

In-memory token bucket via the existing
`apps/web/lib/utils/rate-limit.ts`. Window is 60s.

| Persona       | Default                        | Env override              |
| ------------- | ------------------------------ | ------------------------- |
| Anonymous     | 20 req / 60s, keyed by IP      | `AI_CHAT_RATE_LIMIT_ANON` |
| Authenticated | 60 req / 60s, keyed by user id | `AI_CHAT_RATE_LIMIT_AUTH` |

Excess requests return `429` with a `Retry-After` header.

For multi-instance deployments, the in-memory bucket is replaced by
swapping `lib/utils/rate-limit.ts` for a Redis-backed implementation
— out of scope for v1 but a one-file change.

## Costs and abuse

- **Per-request bound:** `runAgent` runs at most 5 model steps
  (`stepCountIs(5)`) per request, so a single chat turn can do up to
  ~5 round-trips with tool calls. Configurable via
  `RunAgentParams.maxSteps`.
- **Per-request message limits:** the route clamps history to
  50 messages × 4 000 chars/message before invoking the model.
- **Per-IP / per-user rate limiting** — see above.
- **No mutations:** v1 is read-only + `navigate`. The chat cannot
  submit, edit, follow, favourite, or pay on the visitor's behalf
  (Q-023b default). Re-evaluate once the read-only tools are
  battle-tested.

A future spec can add `AI_CHAT_DAILY_BUDGET_USD` to disable the chat
when a daily spend ceiling is exceeded.

## Privacy and prompt injection

- **System prompt sanitisation** —
  `packages/plugin-ai-chat/src/prompts/index.ts → sanitiseForPrompt()`
  strips role markers (`<system>`, `</system>`, `<user>`, `</user>`,
  `<assistant>`, `</assistant>`) from `directoryName` and
  `currentPageUrl` before interpolation.
- **Tool results treated as untrusted data** — the system prompt
  tells the model so explicitly.
- **No third-party data leakage** — tool outputs are JSON-shaped via
  the plugin's tool schemas, never raw row dumps.
- **API key never reaches the client** — `AI_CHAT_API_KEY` is read
  only server-side in `app/api/chat/route.ts`.

## Localisation

Strings live under `ai_chat.*` in `apps/web/messages/<locale>.json`.
All six locales (en / fr / es / de / ar / zh) ship 29 keys each:

- Launcher labels (`LAUNCHER_LABEL`, `LAUNCHER_CLOSE_LABEL`).
- Panel chrome (`TITLE`, `PLACEHOLDER`, `SEND`, `STOP`, `CLOSE`,
  `CLEAR`, `NEW_CHAT`).
- Empty state + scenario chips
  (`EMPTY_STATE_TITLE`, `EMPTY_STATE_BODY`, `WELCOME_CHIP_*`).
- Status (`TYPING`, `ERROR`, `RATE_LIMITED`, `SCENARIO_BLOCKED`,
  `SIGN_IN_CTA`).
- Message decoration (`ASSISTANT_LABEL`, `YOU_LABEL`,
  `TOOL_RESULT_LABEL`, `TOOL_RESULT_FROM`).

The legacy `floating` setting follows the reading direction and opens on the left in Arabic. Explicit left and right placements keep the chosen physical side.

## Bundle impact

The server supplies the validated position or `null` to the directory shell. A disabled directory still has search and navigation commands. Its shell skips the dynamic chat launcher. The launcher loads the AI SDK and panel on first open, including when a wide sidebar or a dedicated route is initially visible.

## Analytics

Five PostHog events are tracked via the typed `AnalyticsEvent` enum
(Spec 016):

| Event                      | When                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `ai_chat_opened`           | Visitor opens the panel                                                                      |
| `ai_chat_closed`           | Visitor closes the panel                                                                     |
| `ai_chat_message_sent`     | Visitor submits a message (carries `scenario` + `length`)                                    |
| `ai_chat_tool_called`      | Model invokes a tool (carries `scenario` + `tool` name)                                      |
| `ai_chat_scenario_blocked` | Server-side rejection (logged server-side; client emission via error-handler is a follow-up) |

## Smoke test recipe

1. Add to `.content/.works/works.yml`:
    ```yaml
    aiChat:
        enabled: true
    ```
2. For the template provider, set `AI_CHAT_API_KEY` in `apps/web/.env.local`. For Work SI or a custom service, configure the public endpoint instead.
3. `pnpm dev`, open `http://localhost:3000`.
4. Click the chat launcher in the bottom-right.
5. Ask "What can I find here?" and check the reply.
6. With the template provider, sign in and ask "What did I submit?" Check that earlier submissions appear with links.
7. With Work SI or a custom endpoint, confirm the chat stays anonymous even after sign-in. Account shortcuts and private submissions must stay hidden.

## Troubleshooting

| Symptom                       | Likely cause                                        |
| ----------------------------- | --------------------------------------------------- |
| Launcher missing              | `aiChat.enabled` is not `true` in works.yml         |
| `503 provider-not-configured` | `AI_CHAT_API_KEY` is unset                          |
| `429 rate-limited`            | Adjust `AI_CHAT_RATE_LIMIT_*` envs                  |
| `403 scenario-not-allowed`    | Scenario not in works.yml's persona allow-list      |
| `401 authentication-required` | An authenticated scenario was requested anonymously |
| Tool returns empty            | The Git-CMS may not be cloned; check `.content/`    |

## Related

- Plugin architecture: [Spec 002](https://github.com/ever-works/directory-web-template/blob/develop/docs/spec/002-plugin-architecture/spec.md)
- Auth providers: [Spec 003](https://github.com/ever-works/directory-web-template/blob/develop/docs/spec/003-auth-providers/spec.md)
- Internationalisation: [Spec 005](https://github.com/ever-works/directory-web-template/blob/develop/docs/spec/005-internationalisation/spec.md)
- Typed analytics events: [Spec 016](https://github.com/ever-works/directory-web-template/blob/develop/docs/spec/016-typed-analytics-events/spec.md)
- Performance budget: [Spec 018](https://github.com/ever-works/directory-web-template/blob/develop/docs/spec/018-performance-budget/spec.md)

## Optional hosted discovery

For a public Work SI directory, configure `aiChat.enabled: true`, `connection: work-si` and `endpoint: https://service.example/api/work-si/ask` inside the chat settings. In the deployment environment, set `WORK_SI_SERVICE_ORIGIN=https://service.example` and `WORK_SI_DIRECTORY_ORIGIN=https://directory.example` with no path or trailing slash. The directory origin must be the one approved by the publisher. Both values are public origins. Do not supply tokens or private URLs. Leave both unset for the existing behavior, including a chat service without public discovery.

The service must support anonymous CORS for that exact directory origin. It returns an approved publication at `GET /api/work-si/manifest` with `origin`, `work_si_release` and `sources`. Each source has a slug, title, description, item path and digest. An answer must name that release and carry a `claims` array matching its sources by slug, item path and digest. Only the exact answer `The published directory does not have enough evidence to answer this question.` may have empty claims. It has no preview. The template checks the current release before continuing and again before showing results. Withdrawal, malformed data or service failure blocks hosted content. The directory and local search remain usable.

### Deploy and test a hosted directory

A citation can include a `span` with `field` set to `description` and integer `start` and `end` offsets. The range includes `start` and excludes `end`, measured in UTF-16 code units. It identifies relevant context and can cover the entire approved description. Invalid ranges block the answer. Older services can omit this field.

Upgrade the Work SI publisher before the hosted directory. For each `GET /api/work-si/manifest?request_id=<uuid>`, the publisher must check the current release and return the same lowercase UUID v4 in the JSON field `request_id`. Hosted chat and discovery reject missing or mismatched IDs, including replies from older publishers. This catches a cached response from an earlier request. It cannot detect a publisher that returns stale data with a fresh ID.

Use HTTPS for both origins. Literal loopback origins are supported for local tests. The question body contains only a question, locale and optional continuation cursor. Hosted chat shows a numbered list of links to local item pages. The preview uses only the approved title and description. The directory can continue to serve its ordinary public pages and search during a chat outage.

Server routes read the manifest with the configured directory origin. They never derive the service address from a request, item, chat message or YAML field. `/llms.txt`, `/llms-full.txt`, `/.well-known/mcp.json` and `/mcp` observe the public release without using the local catalog cache. The short summary lists approved links. The longer summary includes their public descriptions. The read-only tools include `work_si_release` in structured results. Keep private records out of local site content. Bypass CDN caching on these routes and purge older summaries when changing modes.

To run the hosted Playwright test, use the public canvas fixture with `endpoint: https://fixture.example/api/work-si/ask`, `WORK_SI_SERVICE_ORIGIN=https://fixture.example` and `WORK_SI_DIRECTORY_ORIGIN` set to the exact local site origin. Run `hosted-directory.spec.ts` with `E2E_HOSTED_CHAT_FIXTURE=true`. The test intercepts the public endpoints, changes the release and then revokes access. It makes no model requests.

[Desktop source link and preview](../spec/023-ai-chat/screenshots/hosted.png) · [Mobile source link](../spec/023-ai-chat/screenshots/hosted-mobile.png)

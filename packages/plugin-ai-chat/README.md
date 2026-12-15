# `@ever-works/plugin-ai-chat`

AI chat plugin for the Ever Works Directory Web Template.
Read the spec, plan, and tasks under [`docs/spec/023-ai-chat/`](../../docs/spec/023-ai-chat/spec.md).

## What this is

An opt-in chat surface that helps directory visitors browse, search,
submit, and get support — and gives logged-in members an
account-aware assistant (their submissions, favourites, profile).

Built on the [Vercel AI SDK](https://ai-sdk.dev/docs)
(`ai`, `@ai-sdk/react`, `@ai-sdk/openai-compatible`) so it works with
any OpenAI-compatible provider (OpenRouter by default).

## Public visitor connections

Use `aiChat.connection: work-si` or `custom` with a public `aiChat.endpoint`. The plugin's `./visitor` export implements the AI SDK transport for explicit, credential-free questions and validated item previews. The browser sends the current question, locale and optional cursor. These modes do not require a provider key and disable the native chat API. See the [operator guide](../../docs/features/ai-chat.md#work-si-or-a-custom-visitor-service) for the contract and endpoint requirements.

## Built-in provider

Omit `connection` or set it to `template` to retain the built-in provider.

Add an `aiChat` block to your directory's `works.yml`:

```yaml
aiChat:
    enabled: true
    position: floating          # See directory placements below
    provider: openrouter
    model: openai/gpt-4o-mini
    defaultLocale: en
    persist: false
    anonymous:
        enabled: true
        scenarios: [browse, search, submit, pricing, login-help, support]
    authenticated:
        enabled: true
        scenarios: [browse, search, submit, pricing, my-submissions,
                    my-favourites, my-profile, navigate, support]
```

Then set `AI_CHAT_API_KEY` (and optionally `AI_CHAT_BASE_URL` /
`AI_CHAT_MODEL`) in your environment.

## Layout

```
src/
  index.ts          # Public entry
  config.ts         # AiChatConfig Zod schema           (T-002)
  agent.ts          # runAgent() — streamText + tools   (T-004)
  tools/            # searchItems, mySubmissions, etc.  (T-003)
  visitor.ts        # Public visitor transport and safe canvas responses
  prompts/          # System-prompt scaffolding         (T-004)
```

## Constitution & spec

This plugin is governed by the
[Directory Web Template Constitution](../../.specify/memory/constitution.md);
its design rationale lives in
[`docs/spec/023-ai-chat/`](../../docs/spec/023-ai-chat/spec.md).

## Directory placements

Set `aiChat.enabled` and choose `aiChat.position` in `.works/works.yml`. Supported values include `sidebar-left`, `sidebar-right`, `floating-left`, `floating-right`, `page` and `canvas`. The existing `floating`, `sidebar` and `hero-takeover` values remain valid. See the [operator guide](../../docs/features/ai-chat.md) for responsive behavior, header commands and public tool results.

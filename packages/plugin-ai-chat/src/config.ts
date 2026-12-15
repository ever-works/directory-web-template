import { z } from 'zod';

/**
 * `AiChatConfig` schema — validates the `aiChat` block in a
 * directory's `works.yml`. See `docs/spec/023-ai-chat/spec.md §9`.
 *
 * Defaults are chosen so a brand-new template that does **not** set
 * the `aiChat` block at all parses successfully with `enabled: true`,
 * i.e. the chat is **on** by default. In template mode operators without
 * `AI_CHAT_API_KEY` get a silent no-op (the layout mount in
 * `apps/web` skips the launcher when the key is missing) — never a
 * broken launcher.
 */

export const CHAT_POSITIONS = [
	'floating',
	'hero-takeover',
	'sidebar',
	'floating-left',
	'floating-right',
	'sidebar-left',
	'sidebar-right',
	'page',
	'canvas'
] as const;
export type ChatPosition = (typeof CHAT_POSITIONS)[number];

/**
 * Scenarios available to anonymous visitors out of the box. Each
 * scenario name maps to a system-prompt opener and a tool-set filter
 * at agent run time (see T-004 — runAgent).
 */
export const ANONYMOUS_SCENARIOS = ['browse', 'search', 'submit', 'pricing', 'login-help', 'support'] as const;
export type AnonymousScenario = (typeof ANONYMOUS_SCENARIOS)[number];

/**
 * Additional scenarios unlocked when the visitor is signed in. The
 * full authenticated set is the anonymous set ∪ these.
 */
export const AUTHENTICATED_EXTRA_SCENARIOS = ['my-submissions', 'my-favourites', 'my-profile', 'navigate'] as const;
export type AuthenticatedExtraScenario = (typeof AUTHENTICATED_EXTRA_SCENARIOS)[number];

export const AUTHENTICATED_SCENARIOS = [...ANONYMOUS_SCENARIOS, ...AUTHENTICATED_EXTRA_SCENARIOS] as const;
export type AuthenticatedScenario = (typeof AUTHENTICATED_SCENARIOS)[number];

/**
 * Locale identifiers we ship welcome / system-prompt translations
 * for out of the box (mirrors Spec 005). Operators can still set
 * `defaultLocale` to any string — `next-intl` decides at runtime
 * whether it has messages for it.
 */
export const SHIPPED_LOCALES = ['en', 'fr', 'es', 'de', 'ar', 'zh'] as const;

const anonymousPersonaSchema = z.object({
	enabled: z.boolean().default(true),
	scenarios: z
		.array(z.enum(ANONYMOUS_SCENARIOS))
		.min(1, 'at least one scenario must be enabled')
		.default([...ANONYMOUS_SCENARIOS])
});

const authenticatedPersonaSchema = z.object({
	enabled: z.boolean().default(true),
	scenarios: z
		.array(z.enum(AUTHENTICATED_SCENARIOS))
		.min(1, 'at least one scenario must be enabled')
		.default([...AUTHENTICATED_SCENARIOS])
});

/** A published visitor service, never a provider URL with credentials. */
function isPublicEndpoint(endpoint: string): boolean {
	if (/[\\\s?#\p{Cc}]/u.test(endpoint)) return false;
	if (/^\/(?!\/).+/.test(endpoint)) return true;
	if (!/^https:\/\/[^/]/i.test(endpoint) || endpoint.split('/')[2]?.includes('@')) return false;
	try {
		const url = new URL(endpoint);
		return url.protocol === 'https:' && !url.username && !url.password;
	} catch {
		return false;
	}
}

export const AiChatConfigSchema = z
	.object({
		enabled: z.boolean().default(true),
		position: z.enum(CHAT_POSITIONS).default('floating'),
		connection: z.enum(['template', 'work-si', 'custom']).default('template'),
		endpoint: z.string().max(2048).refine(isPublicEndpoint).optional(),
		provider: z.string().min(1).default('openrouter'),
		// Default to an OpenRouter free-tier model so a directory operator
		// who just pastes a free OpenRouter API key gets a working chat
		// at $0/month. Operators wanting better quality can override via
		// `AI_CHAT_MODEL` or by setting `model:` in works.yml. `:free`
		// suffix is OpenRouter's free-tier router; rate-limited per
		// account but never billed.
		model: z.string().min(1).default('meta-llama/llama-3.3-70b-instruct:free'),
		defaultLocale: z.string().min(2).default('en'),
		persist: z.boolean().default(false),
		anonymous: anonymousPersonaSchema.default({
			enabled: true,
			scenarios: [...ANONYMOUS_SCENARIOS]
		}),
		authenticated: authenticatedPersonaSchema.default({
			enabled: true,
			scenarios: [...AUTHENTICATED_SCENARIOS]
		})
	})
	.strict()
	.refine((config) => !config.enabled || config.connection === 'template' || !!config.endpoint, {
		path: ['endpoint'],
		message: 'A public visitor endpoint is required for this connection'
	});

export type AiChatConfig = z.infer<typeof AiChatConfigSchema>;

/**
 * Inferred defaults. Equivalent to `AiChatConfigSchema.parse({})`.
 * Re-exported so consumers can read defaults without paying the
 * Zod parse cost.
 */
export const DEFAULT_AI_CHAT_CONFIG: AiChatConfig = AiChatConfigSchema.parse({});

/**
 * Validates an arbitrary partial config (typically the raw `aiChat`
 * block read from `works.yml`) and returns either a fully-defaulted
 * `AiChatConfig` or a structured Zod error.
 *
 * Consumers in `apps/web` (e.g. the future layout-mount seam) call
 * this on `appConfig.aiChat` — keeping the chat config schema entirely
 * inside this plugin package, in line with Constitution Article I
 * (core must not import from plugin packages).
 */
export function parseAiChatConfig(
	value: unknown
): { ok: true; config: AiChatConfig } | { ok: false; error: z.ZodError } {
	const result = AiChatConfigSchema.safeParse(value ?? {});
	if (result.success) {
		return { ok: true, config: result.data };
	}
	return { ok: false, error: result.error };
}

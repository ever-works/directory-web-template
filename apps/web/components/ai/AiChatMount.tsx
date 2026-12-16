import 'server-only';
import { directoryPins } from '@/lib/agent-access/hosted';
import { cookies } from 'next/headers';
import { CHAT_POSITIONS, parseAiChatConfig } from '@ever-works/plugin-ai-chat';
import { configManager } from '@/lib/config-manager';
import {
	AI_CHAT_TEST_OVERRIDE_COOKIE,
	aiChatTestOverridesAllowed,
	applyAiChatTestOverride,
	isAiChatTestOverrideCookie
} from '@/lib/services/ai-chat-test-overrides';

let missingApiKeyWarned = false;

/** Shared by the directory shell and the guarded chat routes. */
export async function getChatSurface() {
	const appConfig = configManager.getConfig();
	const parsed = parseAiChatConfig(appConfig.aiChat);
	if (!parsed.ok) return null;

	// This component sits in the shared `[locale]` layout, so any request-scoped API
	// it touches (cookies(), auth()) makes EVERY public page render per request and
	// uncacheable (Spec 061). The test-override cookie is only honoured outside
	// production, so it is only read there; the visitor's auth state is resolved
	// in the browser by the launcher.
	let overrideActive = false;
	let testPosition: string | undefined;
	if (aiChatTestOverridesAllowed()) {
		const cookieStore = await cookies();
		overrideActive = isAiChatTestOverrideCookie(cookieStore.get(AI_CHAT_TEST_OVERRIDE_COOKIE)?.value);
		if (overrideActive) testPosition = cookieStore.get('ai-chat-test-position')?.value;
	}
	const config = applyAiChatTestOverride(parsed.config, overrideActive);

	if (!config.enabled || testPosition === 'disabled') return null;

	const position = CHAT_POSITIONS.find((option) => option === testPosition) ?? config.position;
	if (config.connection !== 'template') {
		if (!config.anonymous.enabled || !config.endpoint) return null;
		if (config.connection === 'work-si') {
			try {
				const pins = directoryPins();
				if (pins)
					return config.endpoint === pins.service + '/api/work-si/ask'
						? { position, endpoint: config.endpoint, pins }
						: null;
			} catch {
				return null;
			}
		}
		return { position, endpoint: config.endpoint };
	}

	// Silent fallback: chat is enabled by default in the schema, but if no
	// provider key is set we skip the mount rather than showing a launcher
	// that 503s on first message. Operators get a one-line warning on the
	// server so the missing key is discoverable.
	if (!process.env.AI_CHAT_API_KEY) {
		if (!missingApiKeyWarned) {
			missingApiKeyWarned = true;
			console.warn(
				'[ai-chat] aiChat is enabled but AI_CHAT_API_KEY is not set; the chat launcher is hidden until a key is provided.'
			);
		}
		return null;
	}

	return { position };
}

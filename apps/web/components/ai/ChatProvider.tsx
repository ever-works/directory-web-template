'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useChat, type UseChatHelpers } from '@ai-sdk/react';
import { createVisitorTransport } from '@ever-works/plugin-ai-chat/visitor';
import { DefaultChatTransport, type UIMessage } from 'ai';
import type { AuthenticatedScenario } from '@ever-works/plugin-ai-chat';
import type { ChatRequest } from './ChatLauncher';
import { useAnalytics } from '@/hooks/use-analytics';
import { AnalyticsEvent } from '@/lib/analytics/types';

/**
 * Bridges `@ai-sdk/react`'s `useChat()` to the rest of the AI-chat
 * UI tree. Keeps the surface deliberately narrow: components consume
 * `useAiChat()` and get back the message list, the input handler, the
 * stream status, plus a handful of metadata fields the rest of the
 * UI needs (locale, scenario, isAuthenticated).
 *
 * Single source of state — no parallel `useState` for messages, so
 * there's nothing to drift.
 */

export interface AiChatProviderProps {
	scenario: AuthenticatedScenario;
	locale: string;
	endpoint?: string;
	isAuthenticated: boolean;
	conversationId?: string;
	request?: ChatRequest;
	children: ReactNode;
}

export interface AiChatContextValue {
	scenario: AuthenticatedScenario;
	locale: string;
	isAuthenticated: boolean;
	chat: UseChatHelpers<UIMessage>;
	draft: string;
	setDraft: (value: string) => void;
	request?: ChatRequest;
}

const AiChatContext = createContext<AiChatContextValue | null>(null);

export function AiChatProvider({
	scenario,
	locale,
	endpoint,
	isAuthenticated,
	conversationId,
	request,
	children
}: AiChatProviderProps) {
	const { track } = useAnalytics();
	const [draft, setDraft] = useState('');
	useEffect(() => {
		if (request?.draft) setDraft(request.draft);
	}, [request]);

	// `DefaultChatTransport` is stable across renders; building it inside
	// `useMemo` avoids reconfiguring the underlying fetcher when the parent
	// re-renders with the same scenario/locale.
	const transport = useMemo(
		() =>
			endpoint
				? createVisitorTransport(endpoint, locale)
				: new DefaultChatTransport({
						api: '/api/chat',
						body: () => ({
							scenario,
							locale,
							conversationId,
							currentPageUrl: window.location.origin + window.location.pathname
						})
					}),
		[scenario, locale, conversationId, endpoint]
	);

	const onToolCall = useCallback(
		({ toolCall }: { toolCall: { toolName: string } }) => {
			track(AnalyticsEvent.AI_CHAT_TOOL_CALLED, { scenario, tool: toolCall.toolName });
		},
		[track, scenario]
	);

	const chat = useChat<UIMessage>({ transport, onToolCall });

	const value = useMemo<AiChatContextValue>(
		() => ({ scenario, locale, isAuthenticated, chat, draft, setDraft, request }),
		[scenario, locale, isAuthenticated, chat, draft, request]
	);

	return <AiChatContext.Provider value={value}>{children}</AiChatContext.Provider>;
}

export function useAiChat(): AiChatContextValue {
	const value = useContext(AiChatContext);
	if (!value) {
		throw new Error('useAiChat must be used within <AiChatProvider>.');
	}
	return value;
}

'use client';

import { fetchManifest, readHostedReply, type PublicPins } from '@ever-works/plugin-ai-chat/release';

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useChatMemory } from './ChatMemory';
import { Chat, useChat, type UseChatHelpers } from '@ai-sdk/react';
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
	pins?: PublicPins;
	isAuthenticated: boolean;
	conversationId?: string;
	sessionKey?: string;
	historySurface?: string;
	request?: ChatRequest;
	children: ReactNode;
}

export interface AiChatContextValue {
	scenario: AuthenticatedScenario;
	locale: string;
	isAuthenticated: boolean;
	chat: UseChatHelpers<UIMessage>;
	hosted: boolean;
	resetPreview?: (expected: string) => void;
	draft: string;
	setDraft: (value: string) => void;
	request?: ChatRequest;
}

const AiChatContext = createContext<AiChatContextValue | null>(null);

export function AiChatProvider({
	scenario,
	locale,
	endpoint,
	pins,
	isAuthenticated,
	conversationId,
	sessionKey,
	historySurface,
	request,
	children
}: AiChatProviderProps) {
	const { track } = useAnalytics();
	const memory = useChatMemory();
	const [session] = useState(() => {
		if (sessionKey && memory?.session?.key === sessionKey) return memory.session;
		const invalidate = () => {
			instance.messages = instance.messages.slice(-1).filter((message) => message.role === 'user');
		};
		const transport = endpoint
			? createVisitorTransport(endpoint, locale, pins, invalidate)
			: new DefaultChatTransport<UIMessage>({
					api: '/api/chat',
					body: () => ({
						scenario,
						locale,
						conversationId,
						currentPageUrl: window.location.origin + window.location.pathname
					})
				});
		const instance = new Chat<UIMessage>({
			transport,
			onToolCall: ({ toolCall }) => {
				track(AnalyticsEvent.AI_CHAT_TOOL_CALLED, { scenario, tool: toolCall.toolName });
			}
		});
		return {
			key: sessionKey ?? '',
			chat: instance,
			draft: '',
			...('resetPreview' in transport && { resetPreview: transport.resetPreview })
		};
	});
	const chat = useChat<UIMessage>({ chat: session.chat });
	const [draft, setDraft] = useState(session.draft);
	useEffect(() => {
		if (!memory || !sessionKey) return;
		if (memory.session && memory.session !== session) void memory.session.chat.stop();
		memory.session = session;
		session.draft = draft;
	}, [memory, sessionKey, session, draft]);
	useEffect(() => {
		if (request?.draft) setDraft(request.draft);
	}, [request]);

	const value = useMemo<AiChatContextValue>(
		() => ({
			scenario,
			locale,
			isAuthenticated,
			chat,
			draft,
			setDraft,
			request,
			hosted: !!pins,
			resetPreview: session.resetPreview
		}),
		[scenario, locale, isAuthenticated, chat, draft, request, pins, session.resetPreview]
	);

	return (
		<AiChatContext.Provider value={value}>
			{pins && historySurface ? (
				<HostedHistory key={historySurface} pins={pins}>
					{children}
				</HostedHistory>
			) : (
				children
			)}
		</AiChatContext.Provider>
	);
}

const HistoryReady = createContext(true);

// Keep the panel's heading and close controls available while its contents are being checked.
export function CurrentHistory({ children, fallback = null }: { children: ReactNode; fallback?: ReactNode }) {
	return useContext(HistoryReady) ? children : fallback;
}

// The transport outlives the dialog, rail and page. Validate its existing answers before showing them again.
function HostedHistory({ pins, children }: { pins: PublicPins; children: ReactNode }) {
	const { chat, resetPreview } = useAiChat();
	const [history] = useState(() =>
		chat.messages.flatMap((message) =>
			message.parts.flatMap((part) => {
				if (part.type !== 'data-visitor') return [];
				const data = part.data;
				if (!data || typeof data !== 'object' || !('release' in data) || typeof data.release !== 'string')
					return [];
				return [{ ...data, work_si_release: data.release }];
			})
		)
	);
	const [ready, setReady] = useState(history.length === 0);
	const { service, origin } = pins;

	useEffect(() => {
		const expected = history[0]?.work_si_release;
		if (!expected) return;
		const controller = new AbortController();
		void fetchManifest({ service, origin }, controller.signal)
			.then((manifest) => {
				for (const reply of history) readHostedReply(reply, manifest);
			})
			.catch(() => {
				if (!controller.signal.aborted) resetPreview?.(expected);
			})
			.finally(() => {
				if (!controller.signal.aborted) setReady(true);
			});
		return () => controller.abort();
	}, [history, origin, service, resetPreview]);

	return <HistoryReady.Provider value={ready}>{children}</HistoryReady.Provider>;
}

export function useAiChat(): AiChatContextValue {
	const value = useContext(AiChatContext);
	if (!value) {
		throw new Error('useAiChat must be used within <AiChatProvider>.');
	}
	return value;
}

'use client';

import type { PublicPins } from '@ever-works/plugin-ai-chat/release';

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@heroui/react';
import { MessageCircle, X } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import type { AuthenticatedScenario, ChatPosition } from '@ever-works/plugin-ai-chat';
import { cn } from '@/lib/utils';
import { useAnalytics } from '@/hooks/use-analytics';
import { AnalyticsEvent } from '@/lib/analytics/types';
import { useChatMemory } from './ChatMemory';
import { useCurrentUser } from '@/hooks/use-current-user';

const ChatPanel = dynamic(() => import('./ChatPanel').then((mod) => mod.ChatPanel), { ssr: false });

export interface ChatRequest {
	draft?: string;
}

export interface ChatLauncherProps {
	position?: ChatPosition;
	view?: 'directory' | 'page' | 'canvas';
	request?: ChatRequest;
	scenario: AuthenticatedScenario;
	locale: string;
	endpoint?: string;
	pins?: PublicPins;
	isAuthenticated?: boolean;
	conversationId?: string;
	className?: string;
	children?: ReactNode;
}

const wide = () => window.matchMedia('(min-width: 1280px)');
function subscribe(listener: () => void) {
	const query = wide();
	query.addEventListener('change', listener);
	return () => query.removeEventListener('change', listener);
}

/** Keep one provider mounted as visitors move between a rail, a dialog and the chat pages. */
export function ChatLauncher({
	position = 'floating',
	view = 'directory',
	request,
	scenario,
	locale,
	endpoint,
	pins,
	isAuthenticated,
	conversationId,
	className,
	children
}: ChatLauncherProps) {
	const t = useTranslations('ai_chat');
	const { user, isLoading } = useCurrentUser();
	const { track } = useAnalytics();
	const desktop = useSyncExternalStore(
		subscribe,
		() => wide().matches,
		() => false
	);
	const rail = desktop && (position === 'sidebar' || position.startsWith('sidebar-'));
	const left =
		position.endsWith('-left') ||
		((position === 'floating' || position === 'hero-takeover') &&
			typeof document !== 'undefined' &&
			document.documentElement.dir === 'rtl');
	const dedicated = position === 'page' || position === 'canvas';
	const [expanded, setExpanded] = useState<boolean>();
	const [mounted, setMounted] = useState(false);
	const open = view !== 'directory' || (!dedicated && (expanded ?? rail));
	const mode = view !== 'directory' ? view : rail ? 'rail' : 'dialog';
	const lastOpen = useRef(false);

	useEffect(() => {
		if (request && !dedicated) setExpanded(true);
	}, [request, dedicated]);

	useEffect(() => {
		if (open === lastOpen.current) return;
		lastOpen.current = open;
		if (open) setMounted(true);
		track(open ? AnalyticsEvent.AI_CHAT_OPENED : AnalyticsEvent.AI_CHAT_CLOSED, { scenario });
	}, [open, track, scenario]);

	const memory = useChatMemory();
	const sessionKey = JSON.stringify([
		locale,
		scenario,
		endpoint,
		pins?.origin,
		pins?.service,
		conversationId,
		endpoint ? null : user?.id
	]);
	useEffect(() => {
		if (!endpoint && isLoading) return;
		if (memory?.session && memory.session.key !== sessionKey) {
			void memory.session.chat.stop();
			memory.session = undefined;
		}
	}, [endpoint, isLoading, memory, sessionKey]);

	const Icon = open ? X : MessageCircle;
	return (
		<>
			{view === 'directory' && !dedicated && !(rail && open) && (
				<Button
					type="button"
					color="primary"
					radius="full"
					isIconOnly
					size="lg"
					aria-label={open ? t('LAUNCHER_CLOSE_LABEL') : t('LAUNCHER_LABEL')}
					onPress={() => setExpanded(!open)}
					className={cn('fixed bottom-6 z-50 shadow-md', left ? 'left-6' : 'right-6', className)}
					data-testid="ai-chat-launcher"
				>
					<Icon className="h-5 w-5" aria-hidden="true" />
				</Button>
			)}
			{(open || mounted) && (Boolean(endpoint) || !isLoading) && (
				<ChatPanel
					key={sessionKey}
					sessionKey={sessionKey}
					isOpen={open}
					mode={mode}
					left={left}
					request={request}
					onClose={() => setExpanded(false)}
					scenario={scenario}
					locale={locale}
					endpoint={endpoint}
					pins={pins}
					isAuthenticated={!endpoint && (isAuthenticated ?? Boolean(user?.id))}
					conversationId={conversationId}
				>
					{children}
				</ChatPanel>
			)}
		</>
	);
}

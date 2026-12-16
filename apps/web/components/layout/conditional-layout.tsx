'use client';

import { useState } from 'react';
import dynamic from 'next/dynamic';
import { useLocale } from 'next-intl';
import type { PublicPins } from '@ever-works/plugin-ai-chat/release';
import type { ChatPosition } from '@ever-works/plugin-ai-chat';
import { usePathname, useRouter } from '@/i18n/navigation';
import Header from '@/components/header';
import { Footer } from '@/components/footer';
import { ScrollToTopButton } from '@/components/scroll-to-top-button';
import { DemoBanner } from '@/components/layout/demo-banner';
import type { ChatRequest } from '@/components/ai/ChatLauncher';

const ChatLauncher = dynamic(() => import('@/components/ai/ChatLauncher').then((mod) => mod.ChatLauncher), {
	ssr: false
});

interface ConditionalLayoutProps {
	children: React.ReactNode;
	chatSurface?: { position: ChatPosition; endpoint?: string; pins?: PublicPins } | null;
}

export function ConditionalLayout({ children, chatSurface }: ConditionalLayoutProps) {
	const chatPosition = chatSurface?.position;
	const pathname = usePathname();
	const locale = useLocale();
	const router = useRouter();
	const [request, setRequest] = useState<ChatRequest>();
	const isAuthDemo = pathname.includes('/auth-demo/');
	const canvas = pathname === '/chat/canvas' || pathname.startsWith('/chat/canvas/items/');
	const page = Boolean(chatPosition) && (pathname === '/chat' || canvas);
	const dedicated = chatPosition === 'canvas' || chatPosition === 'page';

	function openChat(draft?: string) {
		setRequest({ draft });
		if (dedicated && !page) router.push(chatPosition === 'canvas' ? '/chat/canvas' : '/chat');
	}

	return (
		<>
			{!isAuthDemo && <DemoBanner />}
			{!isAuthDemo && <Header onChat={chatPosition ? openChat : undefined} showChatButton={dedicated && !page} />}
			<main id="main-content" className="flex min-w-0 flex-1 items-start bg-white dark:bg-[#0a0a0a]">
				{!page && <div className="min-w-0 flex-1">{children}</div>}
				{chatPosition && !isAuthDemo && (
					<ChatLauncher
						scenario="browse"
						locale={locale}
						position={chatPosition}
						endpoint={chatSurface?.endpoint}
						pins={chatSurface?.pins}
						view={page ? (canvas ? 'canvas' : 'page') : 'directory'}
						request={request}
					>
						{page ? children : null}
					</ChatLauncher>
				)}
			</main>
			{!isAuthDemo && !page && (
				<>
					<Footer />
					<ScrollToTopButton
						variant="elegant"
						easing="easeInOut"
						showAfter={400}
						size="md"
						positionClassName={
							chatPosition && !dedicated
								? chatPosition === 'sidebar-right' || chatPosition === 'sidebar'
									? 'bottom-24 xl:right-[24rem] xl:bottom-8'
									: 'bottom-24'
								: undefined
						}
					/>
				</>
			)}
		</>
	);
}

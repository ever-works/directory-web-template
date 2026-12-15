'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Link, usePathname, useRouter } from '@/i18n/navigation';
import { canvasResult } from '@/lib/chat-canvas';
import { CanvasItems } from './CanvasItems';
import { useAiChat } from './ChatProvider';

export function ChatCanvas({ children, onPreview }: { children: ReactNode; onPreview: (open: boolean) => void }) {
	const t = useTranslations('ai_chat');
	const { chat, hosted } = useAiChat();
	const pathname = usePathname();
	const router = useRouter();
	const result = canvasResult(chat.messages);
	const current = pathname.startsWith('/chat/canvas/items/') ? pathname.slice('/chat/canvas'.length) : null;
	const shown = useRef<string | null>(null);

	useEffect(() => {
		if (hosted && !result && current) {
			router.replace('/chat/canvas', { scroll: false });
			return;
		}
		if (!result || shown.current === result.id) return;
		shown.current = result.id;
		const path = result.item ? '/items/' + result.item.slug : null;
		if (current !== path) router.replace('/chat/canvas' + (path ?? ''), { scroll: false });
		onPreview(true);
	}, [result, current, router, onPreview, hosted]);

	if (hosted && current && !result?.items.some((item) => current === '/items/' + item.slug)) return null;
	if (current) {
		return (
			<>
				<div className="sticky top-0 z-10 flex items-center justify-between border-b border-divider bg-content1 px-4 py-4 text-sm">
					<Link href="/chat/canvas" className="flex items-center gap-2">
						<ArrowLeft size={16} aria-hidden />
						{t('CANVAS')}
					</Link>
					<Link href={current} className="flex items-center gap-2">
						{t('OPEN_ITEM')}
						<ArrowUpRight size={16} aria-hidden />
					</Link>
				</div>
				{children}
			</>
		);
	}

	return (
		<div className="mx-auto flex min-h-full max-w-3xl flex-col p-5 md:p-8">
			<h2 className="break-words text-xl font-semibold">
				{result ? (result.title ?? t('RESULTS')) : t('WELCOME_CHIP_BROWSE')}
			</h2>
			{!result && <p className="mt-2 text-sm text-default-600">{t('CANVAS_HINT')}</p>}
			<div className="mt-5">
				{!result ? (
					children
				) : result.items.length ? (
					<CanvasItems items={result.items} />
				) : (
					<p role="status">{t('NO_RESULTS')}</p>
				)}
			</div>
		</div>
	);
}

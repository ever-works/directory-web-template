'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, PanelsTopLeft } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Link, usePathname, useRouter } from '@/i18n/navigation';
import { canvasResult } from '@/lib/chat-canvas';
import { useAiChat } from './ChatProvider';

export function ChatCanvas({ children, onPreview }: { children: ReactNode; onPreview: (open: boolean) => void }) {
	const t = useTranslations('ai_chat');
	const { chat } = useAiChat();
	const pathname = usePathname();
	const router = useRouter();
	const result = canvasResult(chat.messages);
	const current = pathname.startsWith('/chat/canvas/items/') ? pathname.slice('/chat/canvas'.length) : null;
	const shown = useRef<string | null>(null);

	useEffect(() => {
		if (!result || shown.current === result.id) return;
		shown.current = result.id;
		const path = result.item ? '/items/' + result.item.slug : null;
		if (current !== path) router.replace('/chat/canvas' + (path ?? ''), { scroll: false });
		onPreview(true);
	}, [result, current, router, onPreview]);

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
			{result?.items.length ? (
				<>
					<h2 className="mb-4 text-lg font-semibold">{t('RESULTS')}</h2>
					<ul className="divide-y divide-divider rounded-xl border border-divider bg-content1">
						{result.items.map((item) => (
							<li key={item.slug}>
								<Link
									href={'/chat/canvas/items/' + item.slug}
									className="flex items-center justify-between gap-4 p-4 hover:bg-default-100"
								>
									<div>
										<h3 className="font-medium">{item.name}</h3>
										{typeof item.tagline === 'string' && (
											<p className="mt-1 text-sm text-default-600">{item.tagline}</p>
										)}
									</div>
									<ChevronRight size={18} aria-hidden className="shrink-0" />
								</Link>
							</li>
						))}
					</ul>
				</>
			) : (
				<div className="m-auto max-w-xs text-center">
					<PanelsTopLeft size={32} className="mx-auto mb-4 text-default-500" aria-hidden />
					<h2 className="text-lg font-semibold">{t('CANVAS')}</h2>
					<p className="mt-2 text-sm text-default-600">{result ? t('NO_RESULTS') : t('CANVAS_HINT')}</p>
				</div>
			)}
		</div>
	);
}

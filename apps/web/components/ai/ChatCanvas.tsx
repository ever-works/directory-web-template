'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { fetchManifest, type PublicManifest, type PublicPins } from '@ever-works/plugin-ai-chat/release';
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
	const unavailable = hosted && current && !result?.items.some((item) => current === '/items/' + item.slug);

	useEffect(() => {
		if (!result || shown.current === result.id) {
			if (unavailable) router.replace('/chat/canvas', { scroll: false });
			return;
		}
		shown.current = result.id;
		const path = result.item ? '/items/' + result.item.slug : null;
		if (current !== path) router.replace('/chat/canvas' + (path ?? ''), { scroll: false });
		onPreview(true);
	}, [result, current, router, onPreview, unavailable]);

	if (unavailable) return null;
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

/** A matching slug alone cannot authorize a preview from a later release. */
export function HostedCanvasPreview({ slug, pins }: { slug: string; pins: PublicPins }) {
	const { chat } = useAiChat();
	const { setMessages } = chat;
	const result = canvasResult(chat.messages);
	const expected = result?.items.some((entry) => entry.slug === slug) ? result.release : undefined;
	const [preview, setPreview] = useState<PublicManifest | null>(null);
	const { service, origin } = pins;

	useEffect(() => {
		if (!expected) return;
		const controller = new AbortController();
		void fetchManifest({ service, origin }, controller.signal)
			.catch(() => null)
			.then((manifest) => {
				if (controller.signal.aborted) return;
				if (manifest?.work_si_release !== expected || !manifest.sources.some((entry) => entry.slug === slug)) {
					setPreview(null);
					setMessages((current) => (canvasResult(current)?.release === expected ? [] : current));
					return;
				}
				setPreview(manifest);
			});
		return () => controller.abort();
	}, [expected, slug, service, origin, setMessages]);

	const item =
		expected && preview?.work_si_release === expected && preview.origin === origin
			? preview.sources.find((source) => source.slug === slug)
			: undefined;
	if (!item) return null;
	return (
		<article className="mx-auto max-w-3xl break-words p-5 md:p-8">
			<h1 className="text-xl font-semibold">{item.title}</h1>
			<p className="mt-3 whitespace-pre-wrap">{item.description}</p>
		</article>
	);
}

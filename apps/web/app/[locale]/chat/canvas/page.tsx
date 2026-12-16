import { setRequestLocale } from 'next-intl/server';
import { getCachedItems } from '@/lib/content';
import { isDirectoryHit } from '@/lib/chat-canvas';
import { CanvasItems } from '@/components/ai/CanvasItems';
import { getChatSurface } from '@/components/ai/AiChatMount';

// Give the empty workspace useful starting points without sending a chat request.
export default async function CanvasPage({ params }: { params: Promise<{ locale: string }> }) {
	const { locale } = await params;
	setRequestLocale(locale);
	const surface = await getChatSurface();
	if (!surface || surface.pins) return null;
	const { items } = await getCachedItems({ lang: locale });
	const suggestions = items
		.filter(isDirectoryHit)
		.slice(0, 5)
		.map(({ slug, name, description }) => ({
			slug,
			name,
			tagline: typeof description === 'string' ? description.slice(0, 360) : undefined
		}));
	return <CanvasItems items={suggestions} />;
}

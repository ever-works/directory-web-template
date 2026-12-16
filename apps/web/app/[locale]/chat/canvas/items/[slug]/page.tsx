import { setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { fetchManifest } from '@ever-works/plugin-ai-chat/release';
import ItemDetails from '@/app/[locale]/items/[slug]/page';
import { getChatSurface } from '@/components/ai/AiChatMount';

export default async function CanvasItem({ params }: { params: Promise<{ slug: string; locale: string }> }) {
	const { slug, locale } = await params;
	setRequestLocale(locale);
	const surface = await getChatSurface();
	if (!surface) return notFound();
	if (!surface.pins) return <ItemDetails params={params} />;
	const manifest = await fetchManifest(surface.pins).catch(() => null);
	const item = manifest?.sources.find((source) => source.slug === slug);
	if (!item) return notFound();
	return (
		<article className="mx-auto max-w-3xl break-words p-5 md:p-8">
			<h1 className="text-xl font-semibold">{item.title}</h1>
			<p className="mt-3 whitespace-pre-wrap">{item.description}</p>
		</article>
	);
}

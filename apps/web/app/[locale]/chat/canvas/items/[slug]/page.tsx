import { setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { HostedCanvasPreview } from '@/components/ai/ChatCanvas';
import ItemDetails from '@/app/[locale]/items/[slug]/page';
import { getChatSurface } from '@/components/ai/AiChatMount';

export default async function CanvasItem({ params }: { params: Promise<{ slug: string; locale: string }> }) {
	const { slug, locale } = await params;
	setRequestLocale(locale);
	const surface = await getChatSurface();
	if (!surface) return notFound();
	if (!surface.pins) return <ItemDetails params={params} />;
	return <HostedCanvasPreview slug={slug} pins={surface.pins} />;
}

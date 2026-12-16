import { setRequestLocale } from 'next-intl/server';

// The locale shell keeps the conversation mounted when visitors change views.
export default async function ChatPage({ params }: { params: Promise<{ locale: string }> }) {
	const { locale } = await params;
	setRequestLocale(locale);
	return null;
}

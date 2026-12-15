import { notFound } from 'next/navigation';
import { getChatSurface } from '@/components/ai/AiChatMount';

export const metadata = { robots: { index: false, follow: false } };

export default async function ChatLayout({ children }: { children: React.ReactNode }) {
	if (!(await getChatSurface())) notFound();
	return children;
}

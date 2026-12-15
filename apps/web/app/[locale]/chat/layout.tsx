import { notFound } from 'next/navigation';
import { getChatPosition } from '@/components/ai/AiChatMount';

export const metadata = { robots: { index: false, follow: false } };

export default async function ChatLayout({ children }: { children: React.ReactNode }) {
	if (!(await getChatPosition())) notFound();
	return children;
}

'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';
import type { Chat } from '@ai-sdk/react';
import type { UIMessage } from 'ai';

interface ChatSession {
	key: string;
	chat: Chat<UIMessage>;
	draft: string;
	resetPreview?: (expected: string) => void;
}

// One in-memory session per locale layout. No browser storage or module-level user data.
const Memory = createContext<{ session?: ChatSession } | null>(null);

export function ChatMemory({ children }: { children: ReactNode }) {
	const [memory] = useState<{ session?: ChatSession }>(() => ({}));
	return <Memory.Provider value={memory}>{children}</Memory.Provider>;
}

export function useChatMemory() {
	return useContext(Memory);
}

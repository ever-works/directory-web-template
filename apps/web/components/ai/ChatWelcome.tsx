'use client';

import { ArrowUpRight, MessageCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { useAiChat } from './ChatProvider';

interface SuggestionChip {
	labelKey: Parameters<ReturnType<typeof useTranslations<'ai_chat'>>>[0];
	prompt: string;
	authOnly?: boolean;
}

const ANON_CHIPS: SuggestionChip[] = [
	{ labelKey: 'WELCOME_CHIP_BROWSE', prompt: 'Show me popular items in this directory.' },
	{ labelKey: 'WELCOME_CHIP_SEARCH', prompt: 'Find items tagged "open-source".' },
	{ labelKey: 'WELCOME_CHIP_SUBMIT', prompt: 'How do I submit a product?' },
	{ labelKey: 'WELCOME_CHIP_PRICING', prompt: 'What pricing plans are available?' },
	{ labelKey: 'WELCOME_CHIP_SIGN_IN', prompt: 'How do I sign in?' },
	{ labelKey: 'WELCOME_CHIP_SUPPORT', prompt: 'I need help with something.' }
];

const AUTH_CHIPS: SuggestionChip[] = [
	{ labelKey: 'WELCOME_CHIP_MY_SUBMISSIONS', prompt: 'What did I submit recently?', authOnly: true },
	{ labelKey: 'WELCOME_CHIP_MY_FAVOURITES', prompt: 'Show me my favourites.', authOnly: true },
	{ labelKey: 'WELCOME_CHIP_MY_PROFILE', prompt: 'Summarise my profile.', authOnly: true }
];

/**
 * First-run state shown when the conversation is empty. Surfaces a
 * short prompt and shortcuts that send a starter message.
 */
export function ChatWelcome() {
	const t = useTranslations('ai_chat');
	const { isAuthenticated, chat } = useAiChat();
	const chips = isAuthenticated ? [...ANON_CHIPS, ...AUTH_CHIPS] : ANON_CHIPS;

	const sendStarter = (prompt: string) => {
		void chat.sendMessage({ text: prompt });
	};

	return (
		<div className="flex min-h-full flex-col items-center justify-center gap-4 px-5 py-6 text-center">
			<MessageCircle className="size-7 text-primary" aria-hidden />
			<div className="flex max-w-md flex-col gap-2">
				<h2 className="text-xl font-semibold text-foreground">{t('EMPTY_STATE_TITLE')}</h2>
				<p className="text-sm leading-relaxed text-default-600">{t('EMPTY_STATE_BODY')}</p>
			</div>
			<ul className="grid w-full max-w-md grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2">
				{chips.map((chip) => (
					<li key={chip.labelKey}>
						<Button
							variant="outline"
							type="button"
							className="flex h-full w-full whitespace-normal items-center justify-between gap-2 rounded-lg border border-divider px-3 py-2.5 text-start text-sm hover:bg-default-100 focus-visible:ring-2 focus-visible:ring-primary"
							onClick={() => sendStarter(chip.prompt)}
						>
							{t(chip.labelKey)}
							<ArrowUpRight size={15} className="shrink-0 text-default-500" aria-hidden />
						</Button>
					</li>
				))}
			</ul>
		</div>
	);
}

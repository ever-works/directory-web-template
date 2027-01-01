'use client';

import type { PublicPins } from '@ever-works/plugin-ai-chat/release';

import { useEffect, useState, type ReactNode } from 'react';
import { Modal, ModalContent } from '@heroui/react';
import { Columns2, Maximize2, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { AuthenticatedScenario } from '@ever-works/plugin-ai-chat';
import { Link, usePathname } from '@/i18n/navigation';
import { cn } from '@/lib/utils';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { AiChatProvider, CurrentHistory } from './ChatProvider';
import { ChatInput } from './ChatInput';
import { ChatMessages } from './ChatMessages';
import { ChatCanvas } from './ChatCanvas';
import type { ChatRequest } from './ChatLauncher';

export interface ChatPanelProps {
	isOpen: boolean;
	mode: 'dialog' | 'rail' | 'page' | 'canvas';
	left: boolean;
	request?: ChatRequest;
	onClose: () => void;
	scenario: AuthenticatedScenario;
	locale: string;
	endpoint?: string;
	pins?: PublicPins;
	isAuthenticated: boolean;
	conversationId?: string;
	sessionKey?: string;
	children?: ReactNode;
}

const action =
	'grid size-9 shrink-0 place-items-center rounded-lg text-default-600 hover:bg-default-100 focus-visible:ring-2 focus-visible:ring-primary';

export function ChatPanel({
	isOpen,
	mode,
	left,
	request,
	onClose,
	scenario,
	locale,
	endpoint,
	pins,
	isAuthenticated,
	conversationId,
	sessionKey,
	children
}: ChatPanelProps) {
	const t = useTranslations('ai_chat');
	const pathname = usePathname();
	const [preview, setPreview] = useState(pathname.startsWith('/chat/canvas/items/'));
	useEffect(() => {
		if (request) setPreview(false);
	}, [request]);
	const canvas = mode === 'canvas';
	const page = mode === 'page' || canvas;

	const chat = (
		<div className="mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col">
			<div className="flex items-center gap-1 border-b border-divider px-3 py-2">
				<div
					className="min-w-0 flex-1 truncate px-1 text-base font-semibold"
					role="heading"
					aria-level={page ? 1 : 2}
				>
					{t('TITLE')}
				</div>
				{mode !== 'page' && (
					<Link href="/chat" className={action} aria-label={t('FULL_PAGE')} title={t('FULL_PAGE')}>
						<Maximize2 size={17} aria-hidden />
					</Link>
				)}
				{!canvas && (
					<Link href="/chat/canvas" className={action} aria-label={t('CANVAS')} title={t('CANVAS')}>
						<Columns2 size={18} aria-hidden />
					</Link>
				)}
				{page ? (
					<Link href="/" className={action} aria-label={t('CLOSE')}>
						<X size={18} aria-hidden />
					</Link>
				) : (
					<button type="button" className={action} onClick={onClose} aria-label={t('CLOSE')}>
						<X size={18} aria-hidden />
					</button>
				)}
			</div>
			<CurrentHistory
				fallback={
					<div role="status" aria-busy="true">
						{t('TYPING')}
					</div>
				}
			>
				<div className="min-h-0 flex-1 overflow-y-auto">
					<ChatMessages />
				</div>
				<ChatInput focusOnMount={mode === 'dialog'} />
			</CurrentHistory>
		</div>
	);

	return (
		<AiChatProvider
			scenario={scenario}
			locale={locale}
			endpoint={endpoint}
			pins={pins}
			isAuthenticated={isAuthenticated}
			conversationId={conversationId}
			sessionKey={sessionKey}
			historySurface={isOpen ? mode : ''}
			request={request}
		>
			{isOpen && mode === 'dialog' && (
				<Modal
					isOpen
					disableAnimation
					onOpenChange={(open) => {
						if (!open) onClose();
					}}
					hideCloseButton
					size="md"
					placement="bottom-center"
					aria-label={t('TITLE')}
					classNames={{
						base: 'h-[min(80dvh,640px)] sm:m-6',
						wrapper: cn(
							'sm:items-end',
							left ? 'sm:justify-start rtl:sm:justify-end' : 'sm:justify-end rtl:sm:justify-start'
						)
					}}
				>
					<ModalContent
						onKeyDownCapture={(event) => {
							if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
								event.stopPropagation();
								onClose();
							}
						}}
					>
						{chat}
					</ModalContent>
				</Modal>
			)}
			{isOpen && mode === 'rail' && (
				<aside
					aria-label={t('TITLE')}
					data-testid="chat-rail"
					className={cn(
						'sticky top-16 h-[calc(100dvh-4rem)] w-[22rem] shrink-0 border-divider bg-content1',
						left ? 'order-first border-r rtl:order-last' : 'order-last border-l rtl:order-first'
					)}
				>
					{chat}
				</aside>
			)}
			{isOpen && page && (
				<section
					aria-label={t('TITLE')}
					data-testid={canvas ? 'chat-canvas' : 'chat-page'}
					className="flex h-[calc(100dvh-4rem)] min-w-0 flex-1 flex-col bg-content1"
				>
					{canvas && (
						<div className="flex gap-1 border-b border-divider p-2 md:hidden">
							<ToggleGroup
								variant="default"
								className="w-full"
								options={[
									{ value: 'chat', label: t('TITLE') },
									{ value: 'canvas', label: t('CANVAS') }
								]}
								value={preview ? 'canvas' : 'chat'}
								onValueChange={(value) => setPreview(value === 'canvas')}
							/>
						</div>
					)}
					<div className="flex min-h-0 flex-1">
						<div
							className={cn(
								'min-w-0 flex-1',
								canvas && 'md:max-w-[42%] md:basis-96 md:border-r md:border-divider rtl:md:order-last',
								canvas && preview && 'hidden md:block'
							)}
						>
							{chat}
						</div>
						{canvas && (
							<div
								className={cn(
									'min-w-0 flex-1 overflow-y-auto bg-default-50',
									!preview && 'hidden md:block'
								)}
							>
								<CurrentHistory>
									<ChatCanvas onPreview={setPreview}>{children}</ChatCanvas>
								</CurrentHistory>
							</div>
						)}
					</div>
				</section>
			)}
		</AiChatProvider>
	);
}

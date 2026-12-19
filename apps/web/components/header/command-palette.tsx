'use client';

import { useEffect, useId, useState } from 'react';
import { Modal, ModalContent } from '@heroui/react';
import { ArrowUpRight, Columns2, Maximize2, MessageCircle, Search, type LucideIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useRouter } from '@/i18n/navigation';
import { isDirectoryHit, type DirectoryHit } from '@/lib/chat-canvas';

interface Props {
	onClose: () => void;
	onChat?: (draft?: string) => void;
	navigation: Array<{ key: string; label: string; href: string; isExternal?: boolean }>;
}

interface Option {
	label: string;
	icon: LucideIcon;
	select: () => void;
}

export default function CommandPalette({ onClose, onChat, navigation }: Props) {
	const t = useTranslations('ai_chat');
	const locale = useLocale();
	const router = useRouter();
	const list = useId();
	const [text, setText] = useState('');
	const [active, setActive] = useState(0);
	const [results, setResults] = useState<DirectoryHit[]>([]);
	const [status, setStatus] = useState<'idle' | 'loading' | 'failed'>('idle');
	const query = text.trim();

	useEffect(() => {
		setResults([]);
		setStatus(query ? 'loading' : 'idle');
		if (!query) return;
		const controller = new AbortController();
		const timer = setTimeout(async () => {
			try {
				const params = new URLSearchParams({ q: query, lang: locale });
				const response = await fetch('/api/items/listing?' + params, { signal: controller.signal });
				if (!response.ok) throw new Error('Search failed');
				const data = await response.json();
				if (controller.signal.aborted) return;
				setResults(data.items.filter(isDirectoryHit).slice(0, 7));
				setActive(0);
				setStatus('idle');
			} catch {
				if (!controller.signal.aborted) setStatus('failed');
			}
		}, 200);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [query, locale]);

	const visit = (path: string) => () => router.push(path);
	const options: Option[] = results.map((item) => ({
		label: item.name,
		icon: Search,
		select: visit('/items/' + item.slug)
	}));
	const commands: Option[] = [];
	if (onChat) {
		options.push({
			label: query ? t('ASK', { query }) : t('LAUNCHER_LABEL'),
			icon: MessageCircle,
			select: () => onChat(query || undefined)
		});
		commands.push(
			{ label: t('FULL_PAGE'), icon: Maximize2, select: visit('/chat') },
			{ label: t('CANVAS'), icon: Columns2, select: visit('/chat/canvas') }
		);
	}
	for (const item of navigation) {
		if (!item.isExternal && /^\/(?!\/)/.test(item.href)) {
			commands.push({ label: item.label, icon: ArrowUpRight, select: visit(item.href) });
		}
	}
	options.push(
		...commands.filter(({ label }) => label.toLocaleLowerCase(locale).includes(query.toLocaleLowerCase(locale)))
	);
	const index = Math.min(active, options.length - 1);

	useEffect(() => {
		document.getElementById(list + '-' + index)?.scrollIntoView({ block: 'nearest' });
	}, [index, list]);

	function run(option: Option) {
		onClose();
		option.select();
	}

	return (
		<Modal isOpen onClose={onClose} aria-label={t('SEARCH')} placement="top-center" size="xl" disableAnimation>
			<ModalContent>
				<div className="flex items-center gap-3 border-b border-divider py-4 ps-5 pe-12">
					<Search size={20} aria-hidden className="shrink-0 text-default-500" />
					<input
						autoFocus
						type="text"
						role="combobox"
						aria-expanded="true"
						aria-controls={list}
						aria-activedescendant={index >= 0 ? list + '-' + index : undefined}
						aria-label={t('SEARCH')}
						placeholder={t('SEARCH_COMMANDS')}
						maxLength={200}
						className="min-w-0 flex-1 bg-transparent text-base outline-none"
						value={text}
						onChange={(event) => {
							setText(event.target.value);
							setActive(0);
						}}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing || !options.length) return;
							if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
								event.preventDefault();
								setActive(
									(index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
								);
							} else if (event.key === 'Enter') {
								event.preventDefault();
								run(options[index]);
							}
						}}
					/>
				</div>
				{query && !results.length && (
					<p className="px-5 pt-4 text-sm text-default-500" role="status">
						{status === 'failed' ? t('ERROR') : status === 'loading' ? t('SEARCHING') : t('NO_RESULTS')}
					</p>
				)}
				<ul
					id={list}
					role="listbox"
					aria-label={t('SEARCH_COMMANDS')}
					className="max-h-[55dvh] overflow-y-auto p-2"
				>
					{options.map(({ label, icon: Icon }, i) => (
						<li
							key={i}
							id={list + '-' + i}
							role="option"
							aria-selected={index === i}
							onMouseMove={() => setActive(i)}
							onClick={() => run(options[i])}
							className="flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 text-sm aria-selected:bg-default-100"
						>
							<Icon size={17} aria-hidden className="shrink-0 text-default-500" />
							<span className="truncate">{label}</span>
						</li>
					))}
				</ul>
			</ModalContent>
		</Modal>
	);
}

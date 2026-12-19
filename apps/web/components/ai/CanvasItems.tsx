import { ChevronRight } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import type { VisitorCard } from '@ever-works/plugin-ai-chat/visitor';

export function CanvasItems({ items }: { items: VisitorCard[] }) {
	return (
		<ul className="divide-y divide-divider overflow-hidden rounded-xl border border-divider bg-content1">
			{items.map((item, index) => {
				const summary = (
					<div className="min-w-0 break-words">
						<h3 className="font-medium">{item.name}</h3>
						{typeof item.tagline === 'string' && (
							<p className="mt-1 line-clamp-2 text-sm text-default-600">{item.tagline}</p>
						)}
					</div>
				);
				return (
					<li key={(item.slug ?? item.name) + '-' + index}>
						{item.slug ? (
							<Link
								href={'/chat/canvas/items/' + item.slug}
								prefetch={false}
								className="flex items-center justify-between gap-4 p-4 hover:bg-default-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
							>
								{summary}
								<ChevronRight size={18} aria-hidden className="shrink-0 rtl:rotate-180" />
							</Link>
						) : (
							<div className="p-4">{summary}</div>
						)}
					</li>
				);
			})}
		</ul>
	);
}

'use client';

import { FilterProvider } from '@/components/filters/context/filter-context';
import { LayoutGrid } from '@/components/layouts';
import Item from '@/components/item';
import { useItemEngagement } from '@/hooks/use-item-engagement';
import type { ItemData } from '@/lib/content';

/** The item cards of an alternatives page, drawn by the listing grid and card, with their counts. */
export function AlternativesGrid({ items }: { items: ItemData[] }) {
	const { items: itemsWithEngagement } = useItemEngagement(items);

	return (
		<FilterProvider>
			<LayoutGrid>
				{itemsWithEngagement.map((item) => (
					<Item key={item.slug} {...item} layout="grid" />
				))}
			</LayoutGrid>
		</FilterProvider>
	);
}

'use client';

import { FilterProvider } from '@/components/filters/context/filter-context';
import { LayoutGrid } from '@/components/layouts';
import Item from '@/components/item';
import type { ItemData } from '@/lib/content';

/** The item cards of an alternatives page, drawn by the listing grid and card. */
export function AlternativesGrid({ items }: { items: ItemData[] }) {
	return (
		<FilterProvider>
			<LayoutGrid>
				{items.map((item) => (
					<Item key={item.slug} {...item} layout="grid" />
				))}
			</LayoutGrid>
		</FilterProvider>
	);
}

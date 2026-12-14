import { FilterProvider } from '@/components/filters/context/filter-context';
import { FilterURLParser } from '@/components/filters/filter-url-parser';
import { getListingDefaultSort } from '@/lib/utils/settings';

type ListingFilterScopeProps = {
	children: React.ReactNode;
	initialTag?: string | null;
	initialCategory?: string | null;
};

/**
 * A listing's filter state (`FilterProvider`, starting at the homepage's default sort) and the
 * reader that copies the URL into it (`FilterURLParser`).
 *
 * `Listing` renders one around itself, except on the listings with a cached twin, where a layout
 * renders it so it survives the switch between the twin and the dynamic route (Spec 061):
 * `discover/[page]/layout.tsx`, `tags/[tag]/layout.tsx` and `categories/[category]/layout.tsx`.
 */
export function ListingFilterScope({ children, initialTag, initialCategory }: ListingFilterScopeProps) {
	const defaultSort = getListingDefaultSort();
	return (
		<FilterProvider initialTag={initialTag} initialCategory={initialCategory} initialSortBy={defaultSort}>
			<FilterURLParser />
			{children}
		</FilterProvider>
	);
}

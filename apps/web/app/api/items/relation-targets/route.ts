import { NextRequest, NextResponse } from 'next/server';
import { getCachedItems } from '@/lib/content';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { isSupportedLocale } from '@/lib/i18n/locale-names';
import { toRelationTargetOptions, type RelationTargetOption } from '@/lib/item-relations-edit';

/**
 * The items the admin editor's relation picker offers (spec 072): the published items, slug and
 * name only, by name. The same public list the item page resolves relations against, so a picked
 * item is one the page can link to. Every slug and name here is already public (listing pages,
 * `/items.json`).
 */
export const revalidate = 600;

export async function GET(request: NextRequest): Promise<NextResponse<{ items: RelationTargetOption[] }>> {
	// Only a supported locale reaches the content caches, as in GET /api/items/listing (T-3050)
	const requestedLang = new URL(request.url).searchParams.get('lang');
	let lang: string = DEFAULT_LOCALE;
	if (isSupportedLocale(requestedLang)) {
		lang = requestedLang;
	}

	const { items } = await getCachedItems({ lang });
	const response = NextResponse.json({ items: toRelationTargetOptions(items) });
	response.headers.set('Cache-Control', 'public, max-age=60, s-maxage=600, stale-while-revalidate=86400');
	return response;
}

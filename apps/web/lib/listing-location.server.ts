import { getLocationIndexService } from '@/lib/services/location/location-index.service';
import { parseRadiusSearchParams } from '@/lib/utils/location-search-params';
import { getLocationEnabled } from '@/lib/utils/settings';
import type { TagListingQuery, ListingLocation } from '@/lib/tag-listing-page';

/** Resolve the same location the browser asks for, before counting or slicing a tag. */
export async function listingLocation(query: TagListingQuery | URLSearchParams): Promise<ListingLocation | undefined> {
	function read(key: 'near_lat' | 'near_lng' | 'radius' | 'city' | 'country') {
		if (query instanceof URLSearchParams) return query.get(key);
		const value = query[key];
		return (Array.isArray(value) ? value[0] : value) ?? null;
	}

	const lat = read('near_lat');
	const lng = read('near_lng');
	const city = read('city');
	const country = read('country');
	if (!(lat && lng) && !city && !country) return;
	if (!getLocationEnabled()) return;

	const parsed = lat && lng ? parseRadiusSearchParams(lat, lng, read('radius')) : undefined;
	if (parsed && !parsed.ok) return { matches: new Set<string>() };

	try {
		const index = getLocationIndexService();
		if (parsed) {
			const { latitude, longitude, radiusKm } = parsed;
			const hits = await index.queryByRadius({ latitude, longitude, radiusKm, includeRemote: false });
			// The index returns nearest first. Keep that order across page boundaries.
			return {
				matches: new Set(hits.map((hit) => hit.itemSlug)),
				distance: new Map(hits.map((hit) => [hit.itemSlug, hit.distanceKm ?? Infinity]))
			};
		}
		const slugs = city ? await index.queryByCity(city) : await index.queryByCountry(country!);
		return { matches: new Set(slugs) };
	} catch (error) {
		// The optional index can be offline during migrations. Keep the tag usable.
		// A successful lookup with no hits still returns an empty match set above.
		console.error('[listingLocation] Location lookup failed, showing the tag without it:', failureReason(error));
		return undefined;
	}
}

/** Why a lookup failed, without the query's values: a database error repeats the visitor's coordinates after its first line. */
function failureReason(error: unknown): string {
	if (!(error instanceof Error)) return 'unknown error';
	const cause = error.cause instanceof Error ? ` (${error.cause.message})` : '';
	return error.message.split('\n')[0] + cause;
}

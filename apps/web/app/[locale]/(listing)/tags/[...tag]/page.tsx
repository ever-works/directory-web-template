import { Metadata } from "next";
import { setRequestLocale } from 'next-intl/server';
import { getCachedItemsByTag } from "@/lib/content";
import { PER_PAGE } from "@/lib/paginate";
import Listing from "../../listing";
import { getTagsEnabled, getListingDefaultSort } from "@/lib/utils/settings";
import { listingLocation } from "@/lib/listing-location.server";
import { tagListingPage, type TagListingQuery } from "@/lib/tag-listing-page";
import { withActivity } from "@/lib/popularity.server";
import { notFound } from "next/navigation";
import { generateListingMetadata } from "@/lib/seo/listing-metadata";
import { resolveAliasPage } from "@/lib/seo/paging";
import { decodeSegment, findTagBySegment } from "@/lib/seo/route-segment";
import { toTitleCase } from "@/lib/utils";
import { toSearchString } from '@/lib/utils/search-string';

// Enable ISR with 10 minutes revalidation
// Using dynamicParams allows on-demand generation without build-time content errors
export const revalidate = 600;
export const dynamicParams = true;

/**
 * What `/tags/<segments>` (two segments or more; one is tags/[tag]) names, or
 * null when it is not a page of this site: tags switched off, an unknown tag,
 * a malformed page segment, a page past the tag's last page, or any segment
 * after the page. This route ignored all of that, so /tags/zz-unknown/2,
 * /tags/<tag>/abc or /tags/paging/2/extra (read as the tag "paging") each
 * answered 200, indexable, with a canonical of its own.
 */
async function resolveTagListing(segments: readonly string[], locale: string) {
  if (!getTagsEnabled()) return null;

  const [rawTag, ...pageSegments] = segments;
  const tag = decodeSegment(rawTag);
  if (tag === null) return null;

  const bySegment = await getCachedItemsByTag(tag, { lang: locale });
  const matchedTag = findTagBySegment(bySegment.tags, tag);
  if (!matchedTag) return null;
  // A tag named by its display name (`/tags/Open%20Source/2`): list the items
  // of the tag itself, the page the canonical below names. fetchByTag matches
  // items on the tag id only, so the name spelling listed none.
  const result =
    matchedTag.id === tag ? bySegment : await getCachedItemsByTag(matchedTag.id, { lang: locale });

  // Pages of the tag's own items, as <Listing> paginates them; URL filters
  // (?q=, ?categories=) only ever shrink that. NOT `result.total`: fetchByTag
  // returns the whole catalogue's count there, which let /tags/<tag>/<n> answer
  // 200 with an empty, self-canonical listing far past the tag's last page.
  const page = resolveAliasPage(pageSegments, result.items.length, PER_PAGE);
  if (page === null) return null;

  return { ...result, tag: matchedTag.id, matchedTag, page };
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ tag: string[]; locale: string }>;
}): Promise<Metadata> {
  const { tag: tagMeta, locale } = await params;
  const listing = await resolveTagListing(tagMeta, locale);
  if (!listing) {
    notFound();
  }
  const { matchedTag, page, items } = listing;
  // Title and canonical from the tag's id, whatever spelling the URL used
  // (its display name in any case, `/tags/Open%20Source/2`): the URL
  // /tags/<id> publishes. The id itself matches exactly (findTagBySegment).
  const formattedTag = toTitleCase(matchedTag.id);
  const title = page > 1 ? `${formattedTag} Tag - Page ${page}` : `${formattedTag} Tag`;
  const encodedTag = encodeURIComponent(matchedTag.id);
  const path = page > 1 ? `/tags/${encodedTag}/${page}` : `/tags/${encodedTag}`;

  return generateListingMetadata({
    title,
    path,
    locale,
    // The tag's own items (`total` is the whole catalogue, see above).
    itemCount: items.length,
    keywords: [matchedTag.id, "tag", "directory", "listings"],
  });
}

export default async function TagListing({
  params,
  searchParams,
}: {
  params: Promise<{ tag: string[]; locale: string }>;
  searchParams: Promise<TagListingQuery>;
}) {
  const { tag: tagMeta, locale } = await params;
  // Sets the request locale for next-intl's server helpers, so they do not read it
  // from the request headers, which makes a page render per request (Spec 061).
  setRequestLocale(locale);
  const sp = (await searchParams) ?? {};

  // Tags switched off, an unknown tag, or a URL that is not one of the tag's
  // pages: a real 404 (this route has no loading.tsx, so nothing has streamed).
  const listing = await resolveTagListing(tagMeta, locale);
  if (!listing) {
    notFound();
  }

  // `getCachedItemsByTag` returns items already filtered to the path-encoded
  // tag. We layer additional URL filters (search, sort, extra categories) on
  // top, then slice for the current page. Same Spec 020 rule as the discover
  // route: never ship more than `PER_PAGE` items in the RSC payload.
  // `/tags/<id>` builds its page 1 the same way (`tagListingPage`).
  const { items: allItems, categories, tags, tag } = listing;
  const { items: pageItems, total, page, start } = tagListingPage(
    await withActivity(allItems, sp.sort),
    sp,
    listing.page,
    getListingDefaultSort(),
    await listingLocation(sp)
  );

  return (
    <Listing
      categories={categories}
      tags={tags}
      items={pageItems}
      start={start}
      page={page}
      total={total}
      basePath={`/tags/${encodeURIComponent(tag)}`}
      initialTag={tag}
      search={toSearchString(sp)}
    />
  );
}

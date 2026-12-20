import { Metadata } from "next";
import { getCachedConfig, getCachedItems } from "@/lib/content";
import Listing from "../../(listing)/listing";
import { notFound } from "next/navigation";
import { getListingDefaultSort, getTagsEnabled } from "@/lib/utils/settings";
import { listingLocation } from "@/lib/listing-location.server";
import { tagListingPage, type TagListingQuery } from "@/lib/tag-listing-page";
import { withActivity } from "@/lib/popularity.server";
import { toSearchString } from "@/lib/utils/search-string";
import { generateListingMetadata } from "@/lib/seo/listing-metadata";
import { taxonomyDescription, taxonomyTitle } from "@/lib/seo/meta-text";
import { getSiteName } from "@/lib/seo/site-identity";
import { CollectionJsonLd } from "@/components/seo/collection-json-ld";
import { filterItems, toTitleCase } from "@/lib/utils";
import { decodeSegment, findTagByParam } from "@/lib/seo/route-segment";
import { BreadcrumbJsonLd } from "@/components/seo/breadcrumb-json-ld";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { DEFAULT_LOCALE } from "@/lib/constants";

// Search / sort / category variants (`?q=…&sort=…&categories=…`) render here on
// demand. The plain URL, which nearly all traffic and every crawler uses, is
// served by the cached (ISR) twin `cached/page.tsx`: `next.config.ts` rewrites
// `/<locale>/tags/<tag>` there when none of those parameters is present, and
// `layout.tsx` keeps the filter state across the switch between the two (Spec 061).
export const revalidate = 600;
export const dynamicParams = true;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ tag: string; locale: string }>;
}): Promise<Metadata> {
  const { tag, locale } = await params;
  // Next passes the segment still percent-encoded (`a%2Fb`, `caf%C3%A9`). findTagByParam
  // looks it up as given, then decoded, and never throws. A tag id with a `%` still cannot
  // be opened: next-intl's middleware decodeURIs `/tags/100%25` to `/en/tags/100%`, and
  // Next answers HTTP 400 before this page runs. decodedTag is only for the unknown-tag
  // fallback below.
  const decodedTag = decodeSegment(tag) ?? tag;
  const [{ items, tags }, config, siteName] = await Promise.all([
    getCachedItems({ lang: locale }),
    getCachedConfig(),
    getSiteName(),
  ]);
  // Title and canonical from the tag's id, whatever spelling the URL used
  // (`/tags/Open%20Source`): that answered as its own self-canonical duplicate
  // of /tags/<id>. An unknown tag keeps the raw segment; the page below 404s it.
  const matchedTag = findTagByParam(tags, tag);
  const tagName = matchedTag?.name || toTitleCase(matchedTag ? matchedTag.id : decodedTag);
  const path = matchedTag ? `/tags/${encodeURIComponent(matchedTag.id)}` : `/tags/${tag}`;
  const taggedItems = items.filter((item) =>
    item.tags?.some((t: string | { id: string }) => {
      const tagValue = typeof t === "string" ? t : t?.id;
      return tagValue?.toLowerCase() === (matchedTag ? matchedTag.id : decodedTag).toLowerCase();
    })
  );

  // "<Tag> <Items> (N) | <Site>" and a factual description naming the
  // first tagged items (Spec 062).
  const itemsName = config.items_name ?? "Items";
  return generateListingMetadata({
    title: taxonomyTitle({ name: tagName, itemsName, count: taggedItems.length }),
    description: taxonomyDescription({
      name: tagName,
      itemsName,
      count: taggedItems.length,
      siteName,
      description: (matchedTag as { description?: unknown } | undefined)?.description,
      sampleNames: taggedItems.slice(0, 4).map((item) => item.name),
    }),
    path,
    locale,
    itemCount: taggedItems.length,
    keywords: [tagName, itemsName, "directory"],
    hasMarkdownMirror: true,
  });
}

/**
 * Single tag route: page 1 of the tag's listing, filtered, sorted and sliced on
 * the server like `/tags/<id>/<n>` (Spec 020). The tag is in the path; `q`,
 * `sort` and `categories` in the query string, which the listing's filter edits
 * write (`useFilterURLSync`). Infinite scroll and the page links read the next
 * pages from `/api/items/listing?tag=<id>` and `/tags/<id>/<n>`.
 *
 * It used to ship the whole catalogue (3,294 items, 3.1 MB of HTML on the demo
 * content) and narrow it to the tag in the browser.
 */
export default async function TagListing({
  params,
  searchParams,
}: {
  params: Promise<{ tag: string; locale: string }>;
  searchParams: Promise<TagListingQuery>;
}) {
  const tagsEnabled = getTagsEnabled();
  if (!tagsEnabled) {
    notFound();
  }

  const resolvedParams = await params;
  const { locale, tag } = resolvedParams;
  // Sets the request locale for next-intl's server helpers (Spec 061).
  setRequestLocale(locale);
  const sp = (await searchParams) ?? {};

  const { categories, tags, items } = await getCachedItems({ lang: locale });

  // Unknown tag slug → proper 404 (not a soft-404 with full item list).
  // Same lookup as generateMetadata above.
  const matchedTag = findTagByParam(tags, tag);
  if (!matchedTag) {
    notFound();
  }

  // The tag's items, by the matched tag's id: a URL spelling the tag by its
  // display name (`/tags/Open%20Source`, which item pages link) listed nothing
  // while canonicalising to the full /tags/<id>. Matched as `/api/items/listing`
  // matches its `tag=` (`filterItems`, ids compared whole and case-insensitively),
  // which infinite scroll asks for the next pages. Then page 1 of them, as
  // `/tags/<id>/1` lists it (`tagListingPage`).
  const tagItems = filterItems(items, { selectedTags: [matchedTag.id] });
  const { items: pageItems, total, page, start } = tagListingPage(
    await withActivity(tagItems, sp.sort),
    sp,
    1,
    getListingDefaultSort(),
    await listingLocation(sp)
  );

  const tCommon = await getTranslations({ locale, namespace: "common" });
  const localePrefix = locale === DEFAULT_LOCALE ? "" : `/${locale}`;
  const tagName = toTitleCase(matchedTag.id);

  return (
    <>
      <BreadcrumbJsonLd
        items={[
          { name: tCommon("HOME"), url: `${localePrefix || "/"}` },
          { name: tCommon("TAGS"), url: `${localePrefix}/tags` },
          { name: tagName },
        ]}
      />
      {/* CollectionPage + ItemList of the items on this page (Spec 062). */}
      <CollectionJsonLd
        name={matchedTag.name || tagName}
        path={`/tags/${encodeURIComponent(matchedTag.id)}`}
        locale={locale}
        total={total}
        items={pageItems}
      />
      <Listing
        emitBreadcrumbJsonLd={false}
        // `layout.tsx` renders the filter scope, shared with the cached twin.
        filterScopeInLayout
        categories={categories}
        tags={tags}
        items={pageItems}
        total={total}
        start={start}
        page={page}
        // Page links and infinite scroll go on at `/tags/<id>/<n>`, as from `/tags/<id>/1`.
        basePath={`/tags/${encodeURIComponent(matchedTag.id)}`}
        initialTag={matchedTag.id}
        search={toSearchString(sp)}
      />
    </>
  );
}

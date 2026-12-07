/**
 * The relations of a whole directory, resolved against its public items (spec 070): what each
 * item declares, what points at it, and the `/alternatives/<slug>` pages.
 *
 * Built from the item list the pages already read (`getCachedItems()`), so a relation can only
 * point at an item a visitor can open. Pure: no I/O, so it is unit-tested directly.
 */

import {
	ALTERNATIVE_RELATION_TYPES,
	readItemRelations,
	relationTargetSlug,
	type ItemRelationEntry
} from './item-relations';

/** The fields of an item the index reads. */
export interface RelationIndexItem {
	slug: string;
	name?: unknown;
	featured?: boolean;
	relations?: unknown;
}

export interface RelationTarget {
	/** Set when the target is an item of this directory. */
	itemSlug?: string;
	name: string;
	/** Website of a product outside the directory. */
	url?: string;
	/** Slug of the target's `/alternatives/<slug>` page; null when its name has no slug. */
	key: string | null;
}

export interface ResolvedRelation {
	type: string;
	target: RelationTarget;
}

export interface IncomingRelation {
	type: string;
	/** Slug of the item that declares the relation. */
	from: string;
}

export interface AlternativeListing {
	slug: string;
	/** Listed through `open_source_alternative_to`. */
	openSource: boolean;
}

export interface AlternativesPageData {
	key: string;
	target: RelationTarget;
	/** Featured first, then by name. */
	alternatives: AlternativeListing[];
}

export interface AlternativesTargetSummary {
	key: string;
	name: string;
	isItem: boolean;
	count: number;
}

export interface RelationIndex {
	/** What the item declares, resolved; empty for an unknown slug. */
	outgoing(slug: string): ResolvedRelation[];
	/** Relations other items declare toward this item. */
	incoming(slug: string): IncomingRelation[];
	/** The `/alternatives/<key>` page, or null when nothing is listed as an alternative to it. */
	alternatives(key: string): AlternativesPageData | null;
	/** Every target that has at least one alternative: most alternatives first, then by name. */
	alternativeTargets(): AlternativesTargetSummary[];
	itemName(slug: string): string | null;
}

/** Item YAML is not validated: an unquoted `name: 1984` is a number. Anything else unusable reads as the slug. */
function displayName(item: RelationIndexItem): string {
	if (typeof item.name === 'string' && item.name.trim()) return item.name.trim();
	if (typeof item.name === 'number' && Number.isFinite(item.name)) return String(item.name);
	return item.slug;
}

function findItem(items: ReadonlyMap<string, RelationIndexItem>, slug: string): RelationIndexItem | undefined {
	return items.get(slug) ?? items.get(slug.toLowerCase());
}

/**
 * The items by slug, plus each slug in lowercase when no other item has it: a name's slug is
 * lowercase while an item slug may carry capitals, so `findItem` matches either spelling.
 */
function slugLookup(items: ReadonlyMap<string, RelationIndexItem>): Map<string, RelationIndexItem> {
	const lookup = new Map(items);
	for (const [slug, item] of items) {
		const lowercase = slug.toLowerCase();
		if (!lookup.has(lowercase)) lookup.set(lowercase, item);
	}
	return lookup;
}

function itemTarget(item: RelationIndexItem): RelationTarget {
	return { itemSlug: item.slug, name: displayName(item), key: item.slug };
}

/**
 * `item` when it names a public item; else the outside product `name` (whose slug may itself be
 * an item's slug: then it is that item); else nothing.
 */
function resolveTarget(entry: ItemRelationEntry, items: ReadonlyMap<string, RelationIndexItem>): RelationTarget | null {
	if (entry.item) {
		const item = findItem(items, entry.item);
		if (item) return itemTarget(item);
	}
	if (!entry.name) return null;
	const key = relationTargetSlug(entry.name);
	const sameItem = key ? findItem(items, key) : undefined;
	if (sameItem) return itemTarget(sameItem);
	const target: RelationTarget = { name: entry.name, key: key || null };
	if (entry.url) target.url = entry.url;
	return target;
}

function targetIdentity(target: RelationTarget): string {
	if (target.itemSlug) return `item:${target.itemSlug}`;
	if (target.key) return `key:${target.key}`;
	return `name:${target.name.toLowerCase()}`;
}

/** The item's relations, resolved: self-references and repeated type + target pairs left out. */
export function resolveItemRelations(
	item: RelationIndexItem,
	items: ReadonlyMap<string, RelationIndexItem>
): ResolvedRelation[] {
	const resolved: ResolvedRelation[] = [];
	const seen = new Set<string>();
	for (const entry of readItemRelations(item.relations)) {
		const target = resolveTarget(entry, items);
		if (!target) continue;
		if (target.itemSlug === item.slug) continue;
		const identity = `${entry.type}|${targetIdentity(target)}`;
		if (seen.has(identity)) continue;
		seen.add(identity);
		resolved.push({ type: entry.type, target });
	}
	return resolved;
}

interface AlternativesBucket {
	target: RelationTarget;
	members: Map<string, boolean>;
}

function addAlternative(
	buckets: Map<string, AlternativesBucket>,
	target: RelationTarget,
	memberSlug: string,
	openSource: boolean
): void {
	if (!target.key) return;
	if (target.itemSlug === memberSlug) return;
	let bucket = buckets.get(target.key);
	if (!bucket) {
		bucket = { target: { ...target }, members: new Map() };
		buckets.set(target.key, bucket);
	}
	if (!bucket.target.url && target.url) bucket.target.url = target.url;
	const wasOpenSource = bucket.members.get(memberSlug) === true;
	bucket.members.set(memberSlug, wasOpenSource || openSource);
}

function compareListings(items: ReadonlyMap<string, RelationIndexItem>) {
	return (a: AlternativeListing, b: AlternativeListing): number => {
		const itemA = items.get(a.slug);
		const itemB = items.get(b.slug);
		const featuredA = itemA?.featured === true;
		const featuredB = itemB?.featured === true;
		if (featuredA && !featuredB) return -1;
		if (featuredB && !featuredA) return 1;
		const nameA = itemA ? displayName(itemA) : a.slug;
		const nameB = itemB ? displayName(itemB) : b.slug;
		return nameA.localeCompare(nameB);
	};
}

/** Build the index of a directory's relations from its public items. */
export function buildRelationIndex(list: ReadonlyArray<RelationIndexItem>): RelationIndex {
	const items = new Map<string, RelationIndexItem>();
	for (const item of list) {
		if (typeof item?.slug !== 'string' || !item.slug) continue;
		if (!items.has(item.slug)) items.set(item.slug, item);
	}

	const outgoingBySlug = new Map<string, ResolvedRelation[]>();
	const incomingBySlug = new Map<string, IncomingRelation[]>();
	const buckets = new Map<string, AlternativesBucket>();
	const lookup = slugLookup(items);

	for (const item of items.values()) {
		const resolved = resolveItemRelations(item, lookup);
		if (resolved.length === 0) continue;
		outgoingBySlug.set(item.slug, resolved);
		for (const relation of resolved) {
			const targetSlug = relation.target.itemSlug;
			if (targetSlug) {
				const incoming = incomingBySlug.get(targetSlug) ?? [];
				incoming.push({ type: relation.type, from: item.slug });
				incomingBySlug.set(targetSlug, incoming);
			}
			if (!ALTERNATIVE_RELATION_TYPES.has(relation.type)) continue;
			const openSource = relation.type === 'open_source_alternative_to';
			addAlternative(buckets, relation.target, item.slug, openSource);
			// Being an alternative works both ways: the target item's page lists this item too.
			const target = targetSlug ? items.get(targetSlug) : undefined;
			if (target) addAlternative(buckets, itemTarget(item), target.slug, false);
		}
	}

	const byListingOrder = compareListings(items);

	return {
		outgoing: (slug) => outgoingBySlug.get(slug) ?? [],
		incoming: (slug) => incomingBySlug.get(slug) ?? [],
		alternatives(key) {
			const bucket = buckets.get(key);
			if (!bucket || bucket.members.size === 0) return null;
			const alternatives: AlternativeListing[] = [];
			for (const [slug, openSource] of bucket.members) alternatives.push({ slug, openSource });
			alternatives.sort(byListingOrder);
			return { key, target: bucket.target, alternatives };
		},
		alternativeTargets() {
			const summaries: AlternativesTargetSummary[] = [];
			for (const [key, bucket] of buckets) {
				if (bucket.members.size === 0) continue;
				summaries.push({
					key,
					name: bucket.target.name,
					isItem: Boolean(bucket.target.itemSlug),
					count: bucket.members.size
				});
			}
			summaries.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
			return summaries;
		},
		itemName(slug) {
			const item = items.get(slug);
			if (!item) return null;
			return displayName(item);
		}
	};
}

const indexCache = new WeakMap<object, RelationIndex>();

/**
 * {@link buildRelationIndex}, built once per item list. The cached listing (`getCachedItems()`)
 * returns the same array until the content changes, so each page render reuses the index.
 */
export function getRelationIndex(list: ReadonlyArray<RelationIndexItem>): RelationIndex {
	const cached = indexCache.get(list);
	if (cached) return cached;
	const index = buildRelationIndex(list);
	indexCache.set(list, index);
	return index;
}

/** The relations as `/items.json` publishes them: `{ type, item }` or `{ type, name, url? }`. */
export interface PublishedRelation {
	type: string;
	item?: string;
	name?: string;
	url?: string;
}

export function publishedRelations(index: RelationIndex, slug: string): PublishedRelation[] {
	return index.outgoing(slug).map((relation) => {
		if (relation.target.itemSlug) return { type: relation.type, item: relation.target.itemSlug };
		const published: PublishedRelation = { type: relation.type, name: relation.target.name };
		if (relation.target.url) published.url = relation.target.url;
		return published;
	});
}

export type RelationSectionKind =
	| 'ALTERNATIVES'
	| 'ALTERNATIVE_TO'
	| 'OPEN_SOURCE_ALTERNATIVE_TO'
	| 'COMPETITORS'
	| 'INTEGRATES_WITH'
	| 'BUILT_ON'
	| 'BUILT_ON_ITEM'
	| 'FORK_OF'
	| 'FORKS_OF_ITEM'
	| 'REPLACES'
	| 'REPLACED_BY'
	| 'RELATED';

const SECTION_ORDER: ReadonlyArray<RelationSectionKind> = [
	'ALTERNATIVES',
	'ALTERNATIVE_TO',
	'OPEN_SOURCE_ALTERNATIVE_TO',
	'COMPETITORS',
	'INTEGRATES_WITH',
	'BUILT_ON',
	'BUILT_ON_ITEM',
	'FORK_OF',
	'FORKS_OF_ITEM',
	'REPLACES',
	'REPLACED_BY',
	'RELATED'
];

const OUTGOING_SECTION: Readonly<Record<string, RelationSectionKind>> = {
	alternative_to: 'ALTERNATIVE_TO',
	open_source_alternative_to: 'OPEN_SOURCE_ALTERNATIVE_TO',
	competitor_of: 'COMPETITORS',
	integrates_with: 'INTEGRATES_WITH',
	built_on: 'BUILT_ON',
	fork_of: 'FORK_OF',
	replaces: 'REPLACES'
};

const INCOMING_SECTION: Readonly<Record<string, RelationSectionKind>> = {
	competitor_of: 'COMPETITORS',
	integrates_with: 'INTEGRATES_WITH',
	built_on: 'BUILT_ON_ITEM',
	fork_of: 'FORKS_OF_ITEM',
	replaces: 'REPLACED_BY'
};

/**
 * The card a relation type goes to; any other type goes to "Related". Own keys only: a custom
 * type such as `constructor` must not read the object's prototype.
 */
function sectionKind(sections: Readonly<Record<string, RelationSectionKind>>, type: string): RelationSectionKind {
	if (Object.prototype.hasOwnProperty.call(sections, type)) return sections[type];
	return 'RELATED';
}

export interface RelationLink {
	name: string;
	/** Item of this directory: links to its page. */
	itemSlug?: string;
	/** Outside product's website. */
	url?: string;
	/** Its `/alternatives/<key>` page, for an alternative-type target. */
	alternativesKey?: string;
	openSource?: boolean;
}

export interface RelationSection {
	kind: RelationSectionKind;
	links: RelationLink[];
}

function linkIdentity(link: RelationLink): string {
	if (link.itemSlug) return `item:${link.itemSlug}`;
	if (link.alternativesKey) return `key:${link.alternativesKey}`;
	return `name:${link.name.toLowerCase()}`;
}

function outgoingLink(relation: ResolvedRelation): RelationLink {
	const link: RelationLink = { name: relation.target.name };
	if (relation.target.itemSlug) link.itemSlug = relation.target.itemSlug;
	if (relation.target.url) link.url = relation.target.url;
	const isAlternative = ALTERNATIVE_RELATION_TYPES.has(relation.type);
	if (isAlternative && relation.target.key) link.alternativesKey = relation.target.key;
	return link;
}

/**
 * The relation sections of an item page, in display order, each with at least one link. A
 * symmetric type (competitors, integrations) merges both directions; the "Alternatives to
 * <item>" section is the item's alternatives page, without the targets the item itself lists.
 */
export function itemRelationSections(index: RelationIndex, slug: string): RelationSection[] {
	const sections = new Map<RelationSectionKind, Map<string, RelationLink>>();
	const add = (kind: RelationSectionKind, link: RelationLink) => {
		const links = sections.get(kind) ?? new Map<string, RelationLink>();
		const identity = linkIdentity(link);
		if (!links.has(identity)) links.set(identity, link);
		sections.set(kind, links);
	};

	const listedAsTargets = new Set<string>();
	for (const relation of index.outgoing(slug)) {
		const kind = sectionKind(OUTGOING_SECTION, relation.type);
		add(kind, outgoingLink(relation));
		const isAlternative = ALTERNATIVE_RELATION_TYPES.has(relation.type);
		if (isAlternative && relation.target.itemSlug) listedAsTargets.add(relation.target.itemSlug);
	}

	for (const relation of index.incoming(slug)) {
		if (ALTERNATIVE_RELATION_TYPES.has(relation.type)) continue;
		const kind = sectionKind(INCOMING_SECTION, relation.type);
		const name = index.itemName(relation.from) ?? relation.from;
		add(kind, { name, itemSlug: relation.from });
	}

	const page = index.alternatives(slug);
	for (const listing of page?.alternatives ?? []) {
		if (listedAsTargets.has(listing.slug)) continue;
		const name = index.itemName(listing.slug) ?? listing.slug;
		add('ALTERNATIVES', { name, itemSlug: listing.slug, openSource: listing.openSource });
	}

	const result: RelationSection[] = [];
	for (const kind of SECTION_ORDER) {
		const links = sections.get(kind);
		if (links && links.size > 0) result.push({ kind, links: [...links.values()] });
	}
	return result;
}

/**
 * Relations as the editors write them (spec 072). The submit wizard and the admin item editor let a
 * person pick a relation type and a target: another item of the directory (stored as its slug) or
 * a product outside it (a name and an optional website). The server checks what they send with the
 * rules the renderer reads relations with (spec 070, `item-relations.ts`), so a saved relation is
 * one the item page shows.
 *
 * An editor shows only the stored entries it can write back as they are. Any other entry (a type
 * the editor does not offer, an extra key such as `note`, both `item` and `name`, a value the
 * renderer cannot use) is kept as written on every save. A save whose relations did not change
 * leaves the stored value untouched, spelling included.
 *
 * Pure: no I/O, shared by the editor in the browser and the API routes.
 */

import {
	isKnownRelationType,
	normalizeRelationType,
	readRelationText,
	readRelationUrl,
	relationTargetSlug,
	type KnownRelationType
} from './item-relations';
import { slugify } from './utils/slug';

/** Most relations an editor writes for one item; a list stored longer than that may still shrink. */
export const MAX_EDITED_RELATIONS = 20;

/** Longest website an editor writes. The reader has no limit; a write keeps the data file small. */
export const RELATION_URL_MAX_LENGTH = 2048;

/** A relation to another item of the directory, by slug. */
export interface EditedItemRelation {
	type: KnownRelationType;
	item: string;
}

/** A relation to a product outside the directory. */
export interface EditedOutsideRelation {
	type: KnownRelationType;
	name: string;
	/** An `http:` or `https:` URL, as written. */
	url?: string;
}

export type EditedRelation = EditedItemRelation | EditedOutsideRelation;

export type RelationEditErrorCode =
	| 'NOT_A_LIST'
	| 'TOO_MANY'
	| 'INVALID_ENTRY'
	| 'UNKNOWN_TYPE'
	| 'INVALID_TARGET'
	| 'INVALID_URL'
	| 'UNKNOWN_ITEM'
	| 'SELF'
	| 'DUPLICATE'
	| 'UNREADABLE_STORED';

export interface RelationEditError {
	code: RelationEditErrorCode;
	/** Position of the entry in the list sent, when one entry is at fault. */
	index?: number;
}

/** Finds an item of the directory by slug, as the renderer does: exact spelling first, then lowercase. */
export interface RelationItemLookup {
	/** The item's slug as stored, or undefined when no public item has it. */
	find(slug: string): string | undefined;
}

export interface RelationEditContext {
	/** The items an `item` relation may name: the directory's public items, as the renderer reads them. */
	items: RelationItemLookup;
	/** Slugs of the item being edited or created, when known: a relation to any of them is refused. */
	selfSlugs?: readonly string[];
}

/** The stored `relations` value as an editor sees it. */
export interface StoredRelations {
	/** Entries the editor shows and writes back. */
	edited: EditedRelation[];
	/** Entries kept as written on every save from an editor. */
	kept: unknown[];
	/** The value is set but is not a list: an editor can neither read it nor add to it. */
	unreadable: boolean;
}

export type RelationEditResult =
	| { ok: true; changed: false }
	| { ok: true; changed: true; relations: unknown[] }
	| { ok: false; error: RelationEditError };

export type RelationAddResult = { ok: true; relation: EditedRelation } | { ok: false; code: RelationEditErrorCode };

/** An item an editor's picker offers: what it stores and what it shows. */
export interface RelationTargetOption {
	slug: string;
	name: string;
}

const ITEM_ENTRY_KEYS: ReadonlySet<string> = new Set(['type', 'item']);
const OUTSIDE_ENTRY_KEYS: ReadonlySet<string> = new Set(['type', 'name', 'url']);

export function isItemRelation(relation: EditedRelation): relation is EditedItemRelation {
	return 'item' in relation;
}

export function createRelationItemLookup(slugs: Iterable<string>): RelationItemLookup {
	const exact = new Set<string>();
	const lowercase = new Map<string, string>();
	for (const slug of slugs) {
		exact.add(slug);
		const key = slug.toLowerCase();
		if (!lowercase.has(key)) lowercase.set(key, slug);
	}
	return {
		find(slug: string): string | undefined {
			if (exact.has(slug)) return slug;
			return lowercase.get(slug.toLowerCase());
		}
	};
}

function asRecord(value: unknown): Record<string, unknown> | null {
	const isMapping = typeof value === 'object' && value !== null && !Array.isArray(value);
	if (!isMapping) return null;
	return value as Record<string, unknown>;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	return Object.keys(record).every((key) => allowed.has(key));
}

function sameList(left: readonly unknown[], right: unknown): boolean {
	if (!Array.isArray(right)) return false;
	if (left.length !== right.length) return false;
	return left.every((value, index) => sameData(value, right[index]));
}

function sameRecord(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
	const keys = Object.keys(left);
	if (keys.length !== Object.keys(right).length) return false;
	return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameData(left[key], right[key]));
}

/** Whether two values hold the same data; keys may come in any order, as YAML and JSON may order them. */
function sameData(left: unknown, right: unknown): boolean {
	if (Array.isArray(left)) return sameList(left, right);
	const leftRecord = asRecord(left);
	const rightRecord = asRecord(right);
	if (leftRecord && rightRecord) return sameRecord(leftRecord, rightRecord);
	return Object.is(left, right);
}

function isBlank(value: unknown): boolean {
	if (value === undefined || value === null) return true;
	return typeof value === 'string' && value.trim() === '';
}

function readEditedType(value: unknown): KnownRelationType | null {
	const type = normalizeRelationType(value);
	if (!type) return null;
	if (!isKnownRelationType(type)) return null;
	return type;
}

/** The website as written, trimmed: undefined when absent or empty, null when not an http(s) URL. */
function readEditedUrl(value: unknown): string | null | undefined {
	if (isBlank(value)) return undefined;
	if (typeof value !== 'string') return null;
	const text = value.trim();
	if (text.length > RELATION_URL_MAX_LENGTH) return null;
	if (!readRelationUrl(text)) return null;
	return text;
}

function readOutsideRelation(
	record: Record<string, unknown>,
	type: KnownRelationType
): EditedOutsideRelation | null {
	const name = readRelationText(record.name);
	if (!name) return null;
	const relation: EditedOutsideRelation = { type, name };
	const url = readEditedUrl(record.url);
	if (url === null) return null;
	if (url) relation.url = url;
	return relation;
}

/** A stored entry as the editor shows it, or null when the editor cannot write it back as it is. */
function readStoredEntry(raw: unknown): EditedRelation | null {
	const record = asRecord(raw);
	if (!record) return null;
	const type = readEditedType(record.type);
	if (!type) return null;
	if (record.item !== undefined) {
		if (!hasOnlyKeys(record, ITEM_ENTRY_KEYS)) return null;
		const item = readRelationText(record.item);
		if (!item) return null;
		return { type, item };
	}
	if (!hasOnlyKeys(record, OUTSIDE_ENTRY_KEYS)) return null;
	return readOutsideRelation(record, type);
}

/** Splits an item's stored `relations` value into what an editor shows and what it keeps as written. */
export function splitStoredRelations(value: unknown): StoredRelations {
	const split: StoredRelations = { edited: [], kept: [], unreadable: false };
	if (value === undefined || value === null) return split;
	if (!Array.isArray(value)) {
		split.unreadable = true;
		return split;
	}
	for (const raw of value) {
		const entry = readStoredEntry(raw);
		if (entry) {
			split.edited.push(entry);
		} else {
			split.kept.push(raw);
		}
	}
	return split;
}

/** The entry an editor writes to the item's YAML: `{ type, item }` or `{ type, name, url? }`. */
export function toStoredRelation(relation: EditedRelation): Record<string, string> {
	if (isItemRelation(relation)) return { type: relation.type, item: relation.item };
	const entry: Record<string, string> = { type: relation.type, name: relation.name };
	if (relation.url) entry.url = relation.url;
	return entry;
}

function relationText(relation: EditedRelation): string {
	return JSON.stringify(toStoredRelation(relation));
}

/** Whether two edited lists hold the same relations in the same order, as they would be written. */
export function sameRelations(left: readonly EditedRelation[], right: readonly EditedRelation[]): boolean {
	if (left.length !== right.length) return false;
	return left.every((relation, index) => relationText(relation) === relationText(right[index]));
}

/** One relation sent by an editor, or the reason it cannot be stored. */
function readSentEntry(raw: unknown): EditedRelation | RelationEditErrorCode {
	const record = asRecord(raw);
	if (!record) return 'INVALID_ENTRY';
	const type = readEditedType(record.type);
	if (!type) return 'UNKNOWN_TYPE';
	const hasItem = !isBlank(record.item);
	const hasName = !isBlank(record.name);
	if (hasItem === hasName) return 'INVALID_TARGET';
	if (hasItem) {
		const item = readRelationText(record.item);
		if (!item) return 'INVALID_TARGET';
		return { type, item };
	}
	const name = readRelationText(record.name);
	if (!name) return 'INVALID_TARGET';
	const url = readEditedUrl(record.url);
	if (url === null) return 'INVALID_URL';
	const relation: EditedOutsideRelation = { type, name };
	if (url) relation.url = url;
	return relation;
}

/**
 * The target as the renderer resolves it: an item by slug, a name whose slug is an item's slug as
 * that item, any other name by the slug of its `/alternatives` page, or by the name itself.
 */
function targetIdentity(relation: EditedRelation, items: RelationItemLookup): string {
	if (isItemRelation(relation)) {
		const slug = items.find(relation.item) ?? relation.item;
		return `item:${slug.toLowerCase()}`;
	}
	const key = relationTargetSlug(relation.name);
	if (!key) return `name:${relation.name.toLowerCase()}`;
	const slug = items.find(key);
	if (slug) return `item:${slug.toLowerCase()}`;
	return `key:${key}`;
}

/** Type and target, as the renderer de-duplicates them. */
function relationIdentity(relation: EditedRelation, items: RelationItemLookup): string {
	return `${relation.type}|${targetIdentity(relation, items)}`;
}

/** An item that is not public yet (a new submission) is matched by its slug as a page key too. */
function pointsAtSelf(relation: EditedRelation, context: RelationEditContext): boolean {
	const selves = (context.selfSlugs ?? []).filter(Boolean);
	if (selves.length === 0) return false;
	const target = targetIdentity(relation, context.items);
	return selves.some((slug) => isSelfTarget(target, slug));
}

function isSelfTarget(target: string, slug: string): boolean {
	const self = slug.toLowerCase();
	return target === `item:${self}` || target === `key:${self}`;
}

/**
 * Checks a relation that is new to the list: its item exists, it does not point at the item
 * itself and the list does not already hold it. Returns the relation to store (an item's slug as
 * the directory spells it) or the reason it is refused.
 */
function checkNewRelation(
	relation: EditedRelation,
	takenIdentities: ReadonlySet<string>,
	context: RelationEditContext
): RelationAddResult {
	let checked = relation;
	if (isItemRelation(relation)) {
		const slug = context.items.find(relation.item);
		if (!slug) return { ok: false, code: 'UNKNOWN_ITEM' };
		checked = { type: relation.type, item: slug };
	}
	if (pointsAtSelf(checked, context)) return { ok: false, code: 'SELF' };
	const identity = relationIdentity(checked, context.items);
	if (takenIdentities.has(identity)) return { ok: false, code: 'DUPLICATE' };
	return { ok: true, relation: checked };
}

/**
 * Type and target of each kept entry the renderer reads one from (an entry with an extra key such
 * as `note`), so a new relation cannot repeat it. A kept entry with a custom type or no usable
 * target has none: no editor can write the same.
 */
function keptRelationIdentities(kept: readonly unknown[], items: RelationItemLookup): Set<string> {
	const identities = new Set<string>();
	for (const raw of kept) {
		const relation = readSentEntry(raw);
		if (typeof relation === 'string') continue;
		identities.add(relationIdentity(relation, items));
	}
	return identities;
}

/**
 * Whether the editor may add `candidate` to `current`: the rules the server applies to a new entry,
 * plus the size limit. Used by the editor's add row before the request is sent; `kept` are the
 * stored entries the editor keeps as written (`splitStoredRelations(stored).kept`).
 */
export function checkRelationToAdd(
	candidate: unknown,
	current: readonly EditedRelation[],
	context: RelationEditContext,
	kept: readonly unknown[] = []
): RelationAddResult {
	if (current.length >= MAX_EDITED_RELATIONS) return { ok: false, code: 'TOO_MANY' };
	const relation = readSentEntry(candidate);
	if (typeof relation === 'string') return { ok: false, code: relation };
	const taken = keptRelationIdentities(kept, context.items);
	for (const entry of current) {
		taken.add(relationIdentity(entry, context.items));
	}
	return checkNewRelation(relation, taken, context);
}

function countRelationTexts(relations: readonly EditedRelation[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const relation of relations) {
		const text = relationText(relation);
		counts.set(text, (counts.get(text) ?? 0) + 1);
	}
	return counts;
}

/** Uses up one stored copy of `text`: a stored entry sent twice is checked as new the second time. */
function takeStoredText(text: string, counts: Map<string, number>): boolean {
	const count = counts.get(text) ?? 0;
	if (count === 0) return false;
	counts.set(text, count - 1);
	return true;
}

/** Takes `raw` out of `pending` when it is one of them, as read from the item. */
function takeKeptEntry(raw: unknown, pending: unknown[]): boolean {
	const index = pending.findIndex((kept) => sameData(kept, raw));
	if (index < 0) return false;
	pending.splice(index, 1);
	return true;
}

interface SentList {
	relations: EditedRelation[];
	/** Where each relation sits in the list sent, kept entries included, so a refusal points at it. */
	sentIndexes: number[];
}

function isSentList(value: SentList | RelationEditError): value is SentList {
	return 'relations' in value;
}

/**
 * The relations an editor sends. A kept entry sent back as read (a client that echoes the whole
 * stored list) is skipped: the kept entries are added after the list, once.
 */
function readSentList(value: unknown, kept: readonly unknown[]): SentList | RelationEditError {
	// Clients that send optional fields as null mean "none"; the routes ignored or cleared it before
	if (value === null) return { relations: [], sentIndexes: [] };
	if (!Array.isArray(value)) return { code: 'NOT_A_LIST' };
	const pendingKept = [...kept];
	const sent: SentList = { relations: [], sentIndexes: [] };
	for (const [index, raw] of value.entries()) {
		if (takeKeptEntry(raw, pendingKept)) continue;
		const relation = readSentEntry(raw);
		if (typeof relation === 'string') return { code: relation, index };
		sent.relations.push(relation);
		sent.sentIndexes.push(index);
	}
	return sent;
}

/**
 * Checks the relations an editor sends for an item and gives the value to store.
 *
 * - The list sent replaces the entries the editor showed (`splitStoredRelations(stored).edited`);
 *   the entries it kept as written follow them, unchanged.
 * - The list the editor showed, or the stored value sent back as read, changes nothing
 *   (`changed: false`): the stored value stays as written.
 * - An entry already stored is accepted as it is; a new one must name a public item, must not
 *   point at the item itself and must not repeat a type and target of the list or of a kept entry.
 * - A list may not grow past {@link MAX_EDITED_RELATIONS}.
 */
export function checkEditedRelations(
	sent: unknown,
	stored: unknown,
	context: RelationEditContext
): RelationEditResult {
	if (sameData(sent, stored)) return { ok: true, changed: false };
	const split = splitStoredRelations(stored);
	const read = readSentList(sent, split.kept);
	if (!isSentList(read)) return { ok: false, error: read };
	const list = read.relations;
	if (sameRelations(list, split.edited)) return { ok: true, changed: false };
	if (split.unreadable) return { ok: false, error: { code: 'UNREADABLE_STORED' } };
	const grows = list.length > split.edited.length;
	if (grows && list.length > MAX_EDITED_RELATIONS) return { ok: false, error: { code: 'TOO_MANY' } };

	const storedCounts = countRelationTexts(split.edited);
	const taken = keptRelationIdentities(split.kept, context.items);
	for (const relation of list) {
		if (storedCounts.has(relationText(relation))) taken.add(relationIdentity(relation, context.items));
	}

	const relations: unknown[] = [];
	for (const [index, relation] of list.entries()) {
		const isStored = takeStoredText(relationText(relation), storedCounts);
		if (isStored) {
			relations.push(toStoredRelation(relation));
			continue;
		}
		const checked = checkNewRelation(relation, taken, context);
		if (!checked.ok) return { ok: false, error: { code: checked.code, index: read.sentIndexes[index] } };
		taken.add(relationIdentity(checked.relation, context.items));
		relations.push(toStoredRelation(checked.relation));
	}
	relations.push(...split.kept);
	return { ok: true, changed: true, relations };
}

/** Item YAML is not validated: an unquoted `name: 1984` is a number, and a missing name reads as the slug. */
function optionName(name: unknown, slug: string): string {
	if (typeof name === 'string' && name.trim()) return name.trim();
	if (typeof name === 'number' && Number.isFinite(name)) return String(name);
	return slug;
}

/** The picker's options: one per item with a slug, by name. */
export function toRelationTargetOptions(
	items: ReadonlyArray<{ slug?: unknown; name?: unknown }>
): RelationTargetOption[] {
	const options: RelationTargetOption[] = [];
	for (const item of items) {
		if (typeof item.slug !== 'string' || !item.slug) continue;
		options.push({ slug: item.slug, name: optionName(item.name, item.slug) });
	}
	return options.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * The slugs a new submission named `itemName` is stored under, as far as the submit wizard can tell.
 * The server numbers the slug of a name a published item already has (`flowpilot-1`), so that item
 * is another product and stays pickable; the numbered slug is known only once stored, and the
 * submit route checks it then.
 */
export function submissionSelfSlugs(itemName: string, published: readonly RelationTargetOption[]): string[] {
	const slug = slugify(itemName);
	if (!slug) return [];
	const taken = published.some((option) => option.slug === slug);
	if (taken) return [];
	return [slug];
}

const ERROR_MESSAGES: Record<RelationEditErrorCode, string> = {
	NOT_A_LIST: 'relations must be a list',
	TOO_MANY: `An item can have at most ${MAX_EDITED_RELATIONS} relations`,
	INVALID_ENTRY: 'Each relation must be an object with a type and a target',
	UNKNOWN_TYPE:
		'The relation type must be one of: alternative_to, open_source_alternative_to, competitor_of, integrates_with, built_on, fork_of, replaces',
	INVALID_TARGET: 'Each relation needs either an item slug or a product name of at most 200 characters, not both',
	INVALID_URL: 'The website of a relation must be an http or https URL',
	UNKNOWN_ITEM: 'The relation points at an item that is not published in this directory',
	SELF: 'An item cannot be related to itself',
	DUPLICATE: 'The same relation is listed twice',
	UNREADABLE_STORED:
		"This item's relations in the data repository are not a list, so they cannot be changed here"
};

/** The English message an API route answers with. */
export function relationEditErrorMessage(error: RelationEditError): string {
	const message = ERROR_MESSAGES[error.code];
	if (error.index === undefined) return message;
	return `relations[${error.index}]: ${message}`;
}

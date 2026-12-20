'use server';

import 'server-only';
import yaml from 'yaml';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { itemDateMs } from './item-updated-at';
import { parseItemTranslationYaml, parseItemYaml } from './item-yaml';
import { dirExists, fsExists, getContentPath } from './lib';
import { ItemFileCache } from './item-file-cache';
import { isItemSlug } from './item-slug';
import { isPubliclyVisibleItem } from './item-visibility';
import { readGitHeadRevision } from './content-revision';
import { getContentConfigPaths, mergeConfigObjects, PRIMARY_CONTENT_CONFIG_FILENAME } from './content-config-file';
import { parseWorksPricingConfig } from './config/schemas/works-pricing.schema';
import { unstable_cache } from 'next/cache';
import { DEFAULT_LOCALE, PaymentInterval, type PricingProvider } from './constants';
import { isSupportedLocale } from './i18n/locale-names';
import { CACHE_TAGS, CACHE_TTL as CONTENT_CACHE_TTL, DATA_CACHE_MAX_ITEMS } from './cache-config';
import { Collection } from '@/types/collection';
import type { ComparisonData, ComparisonDetail, ComparisonDimension } from '@/types/comparison';
import type {
	FetchPostsOptions,
	FetchPostsResult,
	PostAuthor,
	PostDetail,
	PostSummary,
	PostTaxonomies,
	PostTerm,
	PostTermWithCount
} from '@/types/post';
import type { ItemLocationData } from '@/lib/types/item';
import { DEFAULT_POSTS_PER_PAGE, MAX_POSTS_PER_PAGE } from '@/lib/blog/constants';
import { z } from 'zod';

// Security utility functions
function validateLanguageCode(lang: string): boolean {
	// Only allow alphanumeric characters, hyphens, and underscores
	const validLangPattern = /^[a-zA-Z0-9_-]+$/;
	return validLangPattern.test(lang) && lang.length <= 10;
}

function sanitizeFilename(filename: string): string {
	// Use only the basename to prevent directory traversal
	const sanitized = path.basename(filename);

	// Additional validation
	if (sanitized.includes('..') || sanitized.includes('/') || sanitized.includes('\\')) {
		throw new Error('Invalid filename: contains dangerous characters');
	}

	return sanitized;
}

function validatePath(filepath: string, basePath: string): void {
	const resolvedPath = path.resolve(filepath);
	const resolvedBase = path.resolve(basePath);

	if (!resolvedPath.startsWith(resolvedBase + path.sep) && resolvedPath !== resolvedBase) {
		throw new Error('Invalid file path: outside of allowed directory');
	}
}

function isNodeErrorWithCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return error instanceof Error && 'code' in error && error.code === code;
}

const missingItemWarnings = new Set<string>();
const missingPageWarnings = new Set<string>();

function ensureTrailingSeparator(p: string): string {
	return p.endsWith(path.sep) ? p : p + path.sep;
}

// Picking an item directory's YAML file (`<slug>.yml`, else the first YAML
// without a locale suffix) moved to `pickItemYaml` in `./item-file-cache`.

async function safeReadFile(filepath: string, basePath: string): Promise<string> {
	validatePath(filepath, basePath);
	const resolvedPath = path.resolve(basePath, filepath);
	const [realResolvedPath, realBasePath] = await Promise.all([
		fs.promises.realpath(resolvedPath),
		fs.promises.realpath(path.resolve(basePath))
	]);
	const baseWithSep = ensureTrailingSeparator(realBasePath);
	if (!realResolvedPath.startsWith(baseWithSep) && realResolvedPath !== realBasePath) {
		throw new Error('Invalid file path: outside of allowed directory');
	}
	return fs.promises.readFile(realResolvedPath, { encoding: 'utf8' });
}

/**
 * Validates a URL to ensure it's safe (http/https or relative path).
 * Blocks javascript:, data:, vbscript: and other dangerous protocols.
 */
function isValidUrl(url: string): boolean {
	const trimmed = url.trim();
	// Allow relative paths (starting with /)
	if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
		return true;
	}
	// Allow only http and https
	return trimmed.startsWith('http://') || trimmed.startsWith('https://');
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

// Cap concurrent file-reads to avoid EMFILE on serverless runtimes (Vercel/Lambda),
// which have far smaller fd budgets than typical local machines.
//
// 2026-05-10: lowered Vercel default 16 → 8 after observing repeated EMFILE
// in production under crawler load. The per-call cap is one half of the
// safety; the other half is the in-flight dedup in fetchItems below.
// See `docs/performance/content-loading.md`.
const FS_CONCURRENCY = (() => {
	const raw = Number.parseInt(process.env.CONTENT_FS_CONCURRENCY ?? '', 10);
	if (Number.isFinite(raw) && raw > 0) return raw;
	return process.env.VERCEL === '1' ? 8 : 64;
})();

/**
 * Threshold above which `fetchItems` refuses to return a partial listing
 * and throws instead. Default 10 %.
 *
 * Below the threshold: log loudly, return partial. The page renders
 * slightly shorter but the site stays up — important on serverless
 * runtimes where transient EMFILE on a single item under load shouldn't
 * 500 the whole listing.
 *
 * Above the threshold: hard fail. A 500 with a stack trace is much easier
 * to diagnose than "users are saying we have fewer items today".
 *
 * Tunable via `CONTENT_FAIL_THRESHOLD` env var (decimal, e.g. `0.10`).
 */
const FAIL_LOUD_THRESHOLD = (() => {
	const raw = Number.parseFloat(process.env.CONTENT_FAIL_THRESHOLD ?? '');
	if (Number.isFinite(raw) && raw > 0 && raw <= 1) return raw;
	return 0.1;
})();

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
	if (items.length === 0) return [];
	const effectiveLimit = Math.max(1, Math.min(limit, items.length));
	const results = new Array<R>(items.length);
	let cursor = 0;
	const runners = Array.from({ length: effectiveLimit }, async () => {
		while (true) {
			const i = cursor++;
			if (i >= items.length) return;
			results[i] = await worker(items[i], i);
		}
	});
	await Promise.all(runners);
	return results;
}

function normalizeComparisonDimension(raw: unknown): ComparisonDimension | null {
	if (!isRecord(raw)) return null;

	const name = typeof raw.name === 'string' ? raw.name : '';
	const itemASummary = typeof raw.item_a_summary === 'string' ? raw.item_a_summary : '';
	const itemBSummary = typeof raw.item_b_summary === 'string' ? raw.item_b_summary : '';

	if (!name || !itemASummary || !itemBSummary) {
		return null;
	}

	const itemAScore =
		typeof raw.item_a_score === 'number' && Number.isFinite(raw.item_a_score) ? raw.item_a_score : undefined;
	const itemBScore =
		typeof raw.item_b_score === 'number' && Number.isFinite(raw.item_b_score) ? raw.item_b_score : undefined;
	const winner = raw.winner === 'item_a' || raw.winner === 'item_b' || raw.winner === 'tie' ? raw.winner : undefined;

	return {
		name,
		item_a_summary: itemASummary,
		item_b_summary: itemBSummary,
		item_a_score: itemAScore,
		item_b_score: itemBScore,
		winner
	};
}

function normalizeComparisonData(raw: unknown, fallbackSlug: string): ComparisonData | null {
	if (!isRecord(raw)) return null;

	const slug = typeof raw.slug === 'string' && raw.slug ? raw.slug : fallbackSlug;
	const id = typeof raw.id === 'string' && raw.id ? raw.id : slug;
	const title = typeof raw.title === 'string' ? raw.title : '';
	const itemASlug = typeof raw.item_a_slug === 'string' ? raw.item_a_slug : '';
	const itemBSlug = typeof raw.item_b_slug === 'string' ? raw.item_b_slug : '';
	const itemAName = typeof raw.item_a_name === 'string' ? raw.item_a_name : '';
	const itemBName = typeof raw.item_b_name === 'string' ? raw.item_b_name : '';
	const category = typeof raw.category === 'string' ? raw.category : '';
	const summary = typeof raw.summary === 'string' ? raw.summary : '';
	const verdict = typeof raw.verdict === 'string' ? raw.verdict : '';
	const verdictWinner =
		raw.verdict_winner === 'item_a' || raw.verdict_winner === 'item_b' || raw.verdict_winner === 'tie'
			? raw.verdict_winner
			: undefined;
	const generatedAt =
		typeof raw.generated_at === 'string' && raw.generated_at ? raw.generated_at : new Date(0).toISOString();
	const dimensions = Array.isArray(raw.dimensions)
		? raw.dimensions.map(normalizeComparisonDimension).filter((d): d is ComparisonDimension => d !== null)
		: [];
	const sources = Array.isArray(raw.sources)
		? raw.sources.filter((source): source is string => typeof source === 'string' && source.length > 0)
		: [];

	if (!slug || !title || !itemAName || !itemBName) {
		return null;
	}

	return {
		id,
		slug,
		title,
		item_a_slug: itemASlug,
		item_b_slug: itemBSlug,
		item_a_name: itemAName,
		item_b_name: itemBName,
		category,
		summary,
		verdict,
		verdict_winner: verdictWinner,
		dimensions,
		sources,
		generated_at: generatedAt
	};
}

/**
 * Validates CSS length/size values (e.g., "100px", "50vh", "auto")
 */
function isValidCssSize(value: string): boolean {
	const trimmed = value.trim();
	// Allow common keywords
	if (['auto', 'inherit', 'initial', 'unset'].includes(trimmed)) {
		return true;
	}
	// Allow numeric values with valid CSS units
	const cssPattern = /^\d+(\.\d+)?(px|em|rem|vh|vw|%|pt|cm|mm|in)?$/;
	return cssPattern.test(trimmed);
}

/**
 * Zod schema for validating CustomHeroFrontmatter from YAML
 */
const customHeroFrontmatterSchema = z
	.object({
		background_image: z
			.string()
			.refine(isValidUrl, {
				message: 'Invalid URL: must be http, https, or relative path'
			})
			.optional(),
		theme: z.enum(['light', 'dark', 'auto']).optional(),
		alignment: z.enum(['left', 'center', 'right']).optional(),
		min_height: z
			.string()
			.refine(isValidCssSize, {
				message: 'Invalid CSS size value'
			})
			.optional(),
		overlay_opacity: z.number().min(0).max(1).optional()
	})
	.partial();

interface PrUpdate {
	branch: string;
	title: string;
	body: string;
}

interface Identifiable {
	id: string;
	name: string;
	icon_url?: string;
}

interface TypePagination {
	type: 'standard' | 'infinite';
	itemsPerPage: number;
}

interface FetchComparisonsResult {
	total: number;
	comparisons: ComparisonData[];
}

export interface PricingConfig {
	id: string;
	name: string;
	description: string;
	price: number;
	stripeProductId?: string;
	stripePriceId?: string;
	annualPriceId?: string;
	lemonProductId?: string;
	features?: string[];
	popular?: boolean;
	annualDiscount: number;
	isPremium?: boolean;
	interval?: PaymentInterval;
	trialPeriodDays?: number;
	isActive?: boolean;
	isFeatured?: boolean;
	envKey?: string;
	disabled?: boolean;

	// Trial configuration
	trialAmountId?: string;
	trialAmount?: number;
	isAuthorizedTrialAmount?: boolean;

	// Polar configuration
	polarFreePlanId?: string;
	polarStandardPlanId?: string;
	polarPremiumPlanId?: string;
	polarProductId?: string;

	// LemonSqueezy configuration
	lemonVariantId?: string;
	lemonCheckoutUrl?: string;
}

export interface PricingPlans {
	FREE: PricingConfig;
	STANDARD: PricingConfig;
	PREMIUM: PricingConfig;
}

export interface PricingPlanConfig {
	/**
	 * Default checkout gateway, or `manual` when `works.yml` declares that
	 * payment is handled outside the template (spec 046, EW-131).
	 */
	provider?: PricingProvider;
	plans: PricingPlans;
	currency?: string;
	lemonCheckoutUrl?: string;
}

export interface Category extends Identifiable {
	count?: number;
	image_url?: string;
}

export interface Tag extends Identifiable {
	count?: number;
}

export interface PromoCode {
	code: string;
	description?: string;
	discount_type: 'percentage' | 'fixed' | 'free_shipping';
	discount_value?: number;
	expires_at?: string;
	terms?: string;
	url?: string; // Optional URL to redirect when using the code
}

export interface ItemData {
	name: string;
	slug: string;
	description: string;
	source_url: string;
	category: string | Category | Category[] | string[];
	tags: string[] | Tag[];
	collections?: string[] | Collection[];
	collection?: string;
	featured?: boolean;
	featuredOrder?: number; // "Display Order" of an item an admin features, lowest first (`withFeatured`, lib/popularity.server.ts); not in the YAML
	icon_url?: string;
	updated_at?: string; // raw string timestamp; optional (an item without one is still listed)
	updatedAt?: Date; // parsed `updated_at`; undefined when it is missing or not a date
	promo_code?: PromoCode; // New field for promotional codes
	popularityActivity?: number; // What people did with it, as one number (`withActivity`, lib/popularity.server.ts); not in the YAML
	price?: string | number; // Optional price as display text ("$24.00", "Price on request"), spec 064; read through `itemPriceText`
	markdown?: string; // Optional markdown content from YAML
	// Used to drop the card link's manual `/${locale}` prefix. Card links are now always
	// locale-free (`getItemPath`) because the next-intl `Link` adds the prefix, so this
	// no longer changes the href. Kept for content and callers that still set it.
	is_source_url_active?: boolean;
	action?: 'visit-website' | 'start-survey' | 'buy'; // CTA action type
	showSurveys?: boolean; // Whether to show surveys section (default: true)
	publisher?: string; // Publisher name for display
	location?: ItemLocationData; // Location data from YAML
	status?: string; // Approval status from YAML (draft / pending / approved / rejected); missing means approved
	deleted_at?: string; // Soft-delete timestamp from YAML
	submitted_by?: string; // User id of the submitter, from YAML; the views route skips their own views
}

export interface AuthOptions {
	credentials?: boolean;
	google?: boolean;
	github?: boolean;
	microsoft?: boolean;
	fb?: boolean;
	x?: boolean;
}

export type NovuMail = {
	provider: 'novu';
	template_id?: string;
	default_from: string;
	backend_url?: string;
};

export type ResendMail = {
	provider: 'resend';
	default_from: string;
};

export type AuthProviderType = 'supabase' | 'next-auth' | 'both';

export interface AuthConfig {
	provider: AuthProviderType;

	/**
	 * Supabase configuration
	 */
	supabase?: {
		url: string;
		anonKey: string;
		redirectUrl?: string;
	};

	/**
	 * Next-Auth configuration
	 */
	nextAuth?: {
		enableCredentials?: boolean;
		enableOAuth?: boolean;
		providers?: any[];
	};
}

export interface HeaderSettings {
	submitEnabled: boolean;
	pricingEnabled: boolean;
	layoutEnabled: boolean;
	languageEnabled: boolean;
	themeEnabled: boolean;
	moreEnabled: boolean;
	settingsEnabled: boolean;
	mapEnabled: boolean;
	layoutDefault: string;
	paginationDefault: string;
	themeDefault: string;
}

export interface FooterSettings {
	subscribeEnabled: boolean;
	versionEnabled: boolean;
	themeSelectorEnabled: boolean;
}

export interface HomepageSettings {
	hero_enabled?: boolean;
	search_enabled?: boolean;
	default_view?: string;
	default_sort?: string;
	hero_badge_text?: string;
	hero_title?: string;
	hero_title_gradient?: string;
	hero_description?: string;
}

export interface HeaderConfigSettings {
	submit_enabled?: boolean;
	pricing_enabled?: boolean;
	layout_enabled?: boolean;
	language_enabled?: boolean;
	theme_enabled?: boolean;
	more_enabled?: boolean;
	map_enabled?: boolean;
	layout_default?: string;
	pagination_default?: string;
	theme_default?: string;
}

export interface FooterConfigSettings {
	subscribe_enabled?: boolean;
	version_enabled?: boolean;
	theme_selector_enabled?: boolean;
}

// Import and re-export from canonical location types module
import type { LocationConfigSettings as LocationConfigSettingsType } from '@/lib/types/location';
export type LocationConfigSettings = LocationConfigSettingsType;

export interface LogoSettings {
	logo_image?: string; // Path to logo image (e.g., "/logo.png")
	logo_image_dark?: string; // Optional dark mode variant
	favicon?: string; // Path to favicon/icon (e.g., "/favicon.svg")
}

export interface Settings {
	categories_enabled?: boolean;
	companies_enabled?: boolean;
	tags_enabled?: boolean;
	surveys_enabled?: boolean;
	header?: HeaderConfigSettings;
	homepage?: HomepageSettings;
	footer?: FooterConfigSettings;
	location?: LocationConfigSettings;
}

export interface CustomHeroConfig {
	enabled?: boolean;
	source?: string;
}

export interface CustomHeroFrontmatter {
	background_image?: string;
	theme?: 'light' | 'dark' | 'auto';
	alignment?: 'left' | 'center' | 'right';
	min_height?: string;
	overlay_opacity?: number;
}

export interface CustomHeroContent {
	content: string;
	frontmatter: CustomHeroFrontmatter;
}

export interface CustomNavigationItem {
	label: string;
	path: string;
}

/**
 * Blog settings read from the Work config (`.works/works.yml`).
 *
 * `pagination.per_page` mirrors the platform's `blogSpec` schema so a Work
 * generated by Ever Works and a hand-edited `works.yml` use the same key.
 * `posts_per_page` is accepted as a flatter alias.
 */
export interface BlogConfig {
	pagination?: {
		per_page?: number;
	};
	posts_per_page?: number;
}

export interface Config {
	company_name?: string;
	copyright_year?: number;
	content_table?: boolean;
	item_name?: string;
	items_name?: string;
	app_url?: string;
	auth?: false | AuthOptions;
	mail?: NovuMail | ResendMail;
	generation_method?: 'create-update' | string;
	max_search_queries?: number;
	max_results_per_query?: number;
	max_pages_to_process?: number;
	relevance_threshold_content?: number;
	min_content_length_for_extraction?: number;
	ai_first_generation_enabled?: boolean;
	prompt_comparison_confidence_threshold?: number;
	pr_update?: PrUpdate;
	authConfig?: AuthConfig;
	pricing?: PricingPlanConfig;
	pagination?: TypePagination;
	headerSettings?: HeaderSettings;
	categoriesEnabled?: boolean;
	settings?: Settings;
	logo?: LogoSettings;
	custom_hero?: CustomHeroConfig;
	custom_header?: CustomNavigationItem[];
	custom_footer?: CustomNavigationItem[];
	blog?: BlogConfig;
}

interface FetchOptions {
	lang?: string;
	sortTags?: boolean;
}

async function getConfig() {
	try {
		// Ensure content is available (copies from build to runtime on Vercel)
		const { ensureContentAvailable } = await import('./lib');
		await ensureContentAvailable();

		const contentPath = getContentPath();
		let mergedConfig: Record<string, unknown> | null = null;

		for (const configPath of getContentConfigPaths(contentPath).reverse()) {
			try {
				const raw = await safeReadFile(configPath, contentPath);
				const parsed = yaml.parse(raw);

				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
					throw new Error(`${path.basename(configPath)} must contain a YAML object at the root`);
				}

				mergedConfig = mergeConfigObjects(mergedConfig ?? {}, parsed as Record<string, unknown>);
			} catch (err) {
				if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
					continue;
				}
				throw err;
			}
		}

		return applyPricingValidation(mergedConfig ?? {}) as Config;
	} catch (err) {
		if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
			return {};
		}
		throw err;
	}
}

/**
 * Validates the optional `pricing:` block of `works.yml` (spec 046, EW-131).
 *
 * A config with no `pricing` key is returned untouched, so every existing
 * data repository keeps the built-in default plans. A malformed block is
 * reported field by field and then dropped, which leaves `config.pricing`
 * undefined — the same state as "no pricing configured", so `ConfigProvider`
 * falls back to `getDefaultPricingConfigWithCurrency()` instead of rendering
 * broken plan cards. Deliberately non-fatal: bad pricing metadata must not
 * take a whole directory offline.
 */
function applyPricingValidation(config: Record<string, unknown>): Record<string, unknown> {
	if (config.pricing === undefined || config.pricing === null) {
		return config;
	}

	const { pricing, errors, warnings } = parseWorksPricingConfig(config.pricing);

	for (const warning of warnings) {
		console.warn(`[CONTENT] ${warning}`);
	}

	if (!pricing) {
		console.error(
			`[CONTENT] Invalid "pricing" section in ${PRIMARY_CONTENT_CONFIG_FILENAME}; ` +
				`falling back to the built-in pricing plans:\n  - ${errors.join('\n  - ')}`
		);

		const sanitized = { ...config };
		delete sanitized.pricing;

		return sanitized;
	}

	return { ...config, pricing };
}

const getCachedConfigForRevision = unstable_cache(
	async (_revision: string) => {
		return await getConfig();
	},
	['config'],
	{ revalidate: CONTENT_CACHE_TTL.CONFIG, tags: [CACHE_TAGS.CONTENT] }
);

/**
 * Cached site config, keyed by the content revision (Spec 061). It used to be a
 * 60-second cache: as every page's layout reads it, that capped every cached
 * page's lifetime (and its CDN `s-maxage`) at 60 s. Keyed by the checkout's HEAD,
 * a sync that brings a new commit reads the new works.yml at once, and config
 * writes from the admin revalidate the content tag (config-manager).
 */
export const getCachedConfig = async () => getCachedConfigForRevision(await getContentRevision());

/**
 * A filesystem failure (EMFILE, EACCES, EIO, ...) rather than bad file content.
 * Node's system errors carry `syscall`; YAML parse errors and TypeErrors do not.
 */
function isIoError(error: unknown): boolean {
	return error instanceof Error && 'syscall' in error && !isNodeErrorWithCode(error, 'ENOENT');
}

/**
 * `throwIoErrors`: let IO errors (not ENOENT) propagate instead of returning `null`,
 * so the cached listing walk counts them against the fail-loud threshold and retries
 * the item, rather than remembering a transient EMFILE as "unparseable" (Spec 061).
 */
async function parseItem(
	base: string,
	filename: string,
	slugOverride?: string,
	{ throwIoErrors = false }: { throwIoErrors?: boolean } = {}
): Promise<ItemData | null> {
	try {
		// Sanitize filename to prevent path traversal attacks
		const sanitizedFilename = sanitizeFilename(filename);

		const filepath = path.join(base, sanitizedFilename);

		// Use secure file reading function
		const content = await safeReadFile(filepath, base);
		// A missing or unreadable updated_at keeps the item (spec 061 R16).
		return parseItemYaml(content, slugOverride ?? path.basename(sanitizedFilename, path.extname(sanitizedFilename)));
	} catch (error) {
		if (isNodeErrorWithCode(error, 'ENOENT')) {
			if (!missingItemWarnings.has(filename)) {
				missingItemWarnings.add(filename);
				console.warn(`[CONTENT] Skipping item with missing YAML file: ${filename}`);
			}
			return null;
		}
		if (throwIoErrors && isIoError(error)) {
			throw error;
		}
		console.error(`Failed to parse item ${filename}:`, error);
		return null;
	}
}

async function parseTranslation(
	base: string,
	filename: string,
	{ throwIoErrors = false }: { throwIoErrors?: boolean } = {}
) {
	try {
		// Sanitize filename to prevent path traversal attacks
		const sanitizedFilename = sanitizeFilename(filename);

		const filepath = path.join(base, sanitizedFilename);

		// Use secure file reading function
		const content = await safeReadFile(filepath, base);
		return parseItemTranslationYaml(content);
	} catch (error) {
		if (throwIoErrors && isIoError(error)) {
			throw error;
		}
		return null;
	}
}

/**
 * Process-wide content caches (Spec 061).
 *
 * Next.js loads this module more than once per process: pages render in one
 * Turbopack runtime, route handlers and instrumentation (the background sync)
 * in another. Module-level Maps were therefore duplicated, and the sync's
 * `clearFetchItemsCache()` never reached the caches the pages read. Keeping the
 * caches on `globalThis` gives every copy of the module the same instances.
 */
interface ContentCacheState {
	parsedYamlFiles: Map<string, { mtimeMs: number; size: number; data: unknown }>;
	fetchItems: Map<string, { data: FetchItemsResult; timestamp: number }>;
	directories: Map<string, DirectoryCache>;
	itemFiles: ItemFileCache<ItemData>;
	categories: Map<string, { data: Map<string, Category>; timestamp: number }>;
	tags: Map<string, { data: Map<string, Tag>; timestamp: number }>;
	inFlight: Map<string, Promise<FetchItemsResult>>;
	repair: { promise: Promise<boolean> | null; lastSignature: string | null };
	/** Bumped by clearFetchItemsCache(): a walk that started before a clear must not store its result. */
	generation: number;
}

const CONTENT_CACHE_STATE_KEY = Symbol.for('ever-works.content-cache-state.v1');

function contentCacheState(): ContentCacheState {
	const holder = globalThis as typeof globalThis & { [CONTENT_CACHE_STATE_KEY]?: ContentCacheState };
	if (!holder[CONTENT_CACHE_STATE_KEY]) {
		holder[CONTENT_CACHE_STATE_KEY] = {
			parsedYamlFiles: new Map(),
			fetchItems: new Map(),
			directories: new Map(),
			// Parsed base item YAML shared by every locale and option set. `clearFetchItemsCache()`
			// drops its snapshot; parsed files are re-validated by mtime/size, so a cleared cache
			// costs a readdir + stat per item, not a re-parse. IO errors propagate: the cache does
			// not remember them, and the walk counts them.
			itemFiles: new ItemFileCache<ItemData>({
				parseItem: (dir, filename, slug) => parseItem(dir, filename, slug, { throwIoErrors: true }),
				parseTranslation: (dir, filename) => parseTranslation(dir, filename, { throwIoErrors: true }),
				sanitizeSlug: sanitizeFilename,
				assertInside: validatePath,
				concurrency: FS_CONCURRENCY
			}),
			categories: new Map(),
			tags: new Map(),
			inFlight: new Map(),
			repair: { promise: null, lastSignature: null },
			generation: 0
		};
	}
	return holder[CONTENT_CACHE_STATE_KEY]!;
}

/**
 * Per-locale listing results kept at once (`fetchItems` cache entries, one per
 * locale and option set). Rebuilding an evicted one from the shared parsed items
 * takes a few ms, so the cap keeps memory flat on sites with many locales.
 * Override with `CONTENT_LISTING_CACHE_MAX_ENTRIES`.
 */
const LISTING_CACHE_MAX_ENTRIES = (() => {
	const raw = Number.parseInt(process.env.CONTENT_LISTING_CACHE_MAX_ENTRIES ?? '', 10);
	return Number.isFinite(raw) && raw > 0 ? raw : 16;
})();

/**
 * Parsed `categories.yml` / `tags.yml` / `collections.yml` (and their locale
 * overlays), keyed by path and re-parsed only when the file's mtime or size
 * changes. Every locale and every cache refresh used to parse them again; on a
 * directory with a large tag list that was a few hundred ms per locale (Spec 061).
 * The parsed value is shared: callers copy before mutating.
 */
const parsedYamlFileCache = contentCacheState().parsedYamlFiles;

async function readParsedYamlFile(filepath: string, basePath: string): Promise<unknown> {
	validatePath(filepath, basePath);
	const stat = await fsp.stat(filepath);
	const cached = parsedYamlFileCache.get(filepath);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return cached.data;
	}
	const data = yaml.parse(await safeReadFile(filepath, basePath));
	parsedYamlFileCache.set(filepath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
	return data;
}

async function readCollection<T extends Identifiable>(
	type: 'categories' | 'tags' | 'collections',
	options: FetchOptions = {}
): Promise<Map<string, T>> {
	try {
		// Ensure content is available (copies from build to runtime on Vercel)
		const { ensureContentAvailable } = await import('./lib');
		await ensureContentAvailable();

		const contentPath = getContentPath();
		const collectionDir = path.join(contentPath, type);

		const useDir = await dirExists(collectionDir);
		const collectionPath = useDir ? path.join(collectionDir, `${type}.yml`) : path.join(contentPath, `${type}.yml`);

		const parsed = await readParsedYamlFile(collectionPath, contentPath);
		// Handle empty YAML files or null content
		const list: T[] = Array.isArray(parsed) ? parsed : [];
		// Copy each entry (arrays included): the parsed list is cached, and populate()
		// mutates `count` and `items` on these.
		const collection = new Map(list.map((item) => [item.id, cloneCollectionEntry(item)]));

		if (useDir && options.lang && options.lang !== 'en') {
			// Validate language code to prevent path traversal
			if (!validateLanguageCode(options.lang)) {
				console.warn(`[CONTENT] Invalid language code "${options.lang}" (ignoring translations).`);
			} else {
				const translationPath = path.join(collectionDir, sanitizeFilename(`${type}.${options.lang}.yml`));
				const translations = (await readParsedYamlFile(translationPath, collectionDir).catch(() => null)) as
					| T[]
					| null;
				if (Array.isArray(translations)) {
					for (const translation of translations) {
						const item = collection.get(translation.id);
						if (item) {
							collection.set(translation.id, cloneCollectionEntry({ ...item, ...translation }));
						}
					}
				}
			}
		}

		return collection;
	} catch (err) {
		if (isNodeErrorWithCode(err, 'ENOENT')) {
			// Bootstrap missing collection files, so first read creates the YAML on disk
			try {
				const contentPath = getContentPath();
				const collectionDir = path.join(contentPath, type);
				const useDir = await dirExists(collectionDir);

				const collectionPath = useDir
					? path.join(collectionDir, `${type}.yml`)
					: path.join(contentPath, `${type}.yml`);

				await fsp.mkdir(path.dirname(collectionPath), { recursive: true });
				await fsp.writeFile(collectionPath, '[]\n', 'utf-8');
			} catch (createErr) {
				console.error(`[CONTENT] Failed to bootstrap missing ${type}.yml:`, createErr);
			}

			return new Map();
		}
		throw err;
	}
}

async function readCategories(options: FetchOptions): Promise<Map<string, Category>> {
	return readCollection<Category>('categories', options);
}

async function readTags(options: FetchOptions): Promise<Map<string, Tag>> {
	return readCollection<Tag>('tags', options);
}

async function readCollections(options: FetchOptions): Promise<Map<string, Collection>> {
	const collections = await readCollection<Collection>('collections', options);

	return new Map(
		Array.from(collections.entries()).map(([id, collection]) => [
			id,
			{
				...collection,
				slug: collection.slug || id,
				description: collection.description || '',
				item_count: collection.item_count || 0,
				items: Array.isArray(collection.items) ? collection.items : [],
				isActive: collection.isActive !== false
			}
		])
	);
}

function toSlug(text: string): string {
	return text
		.toLowerCase()
		.replace(/[&]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/(^-|-$)/g, '');
}

function populate<T extends Identifiable>(item: string | T, collection: Map<string, T & { count?: number }>): T {
	const id = typeof item === 'string' ? item : item.id;
	const name = typeof item === 'string' ? item : item.name;

	// Direct lookup first, then try slug-based lookup.
	// Items often reference categories by display name (e.g. "Communication Tools")
	// while categories.yml uses slug IDs (e.g. "communication-tools").
	let populated = collection.get(id);
	let resolvedId = id;

	if (!populated) {
		const slugId = toSlug(id);
		populated = collection.get(slugId);
		if (populated) {
			resolvedId = slugId;
		}
	}

	const result = { id: resolvedId, name } as T;

	if (populated) {
		result.name = populated.name;
		populated.count = (populated.count || 0) + 1;
	} else {
		collection.set(resolvedId, { ...result, count: 1 });
	}

	return result;
}

function populateCategory(category: string | Category, categories: Map<string, Category>) {
	return populate<Category>(category, categories);
}

function populateTag(tag: string | Tag, tags: Map<string, Tag>) {
	return populate<Tag>(tag, tags);
}

function populateCollection(
	collection: string | Collection,
	collections: Map<string, Collection>,
	itemSlug?: string
): Collection {
	const id = typeof collection === 'string' ? collection : collection.id;
	const name = typeof collection === 'string' ? collection : collection.name;

	const populated = collections.get(id);
	if (populated) {
		populated.slug = populated.slug || populated.id;
		populated.items = Array.isArray(populated.items) ? populated.items : [];
		if (itemSlug && !populated.items.includes(itemSlug)) {
			populated.items.push(itemSlug);
		}
		populated.item_count = populated.items.length;
		return populated;
	} else {
		const items = itemSlug ? [itemSlug] : [];
		const newCollection = {
			id,
			name,
			slug: id,
			description: '',
			item_count: items.length,
			items,
			isActive: true
		};
		collections.set(id, newCollection);
		return newCollection;
	}
}

function getLegacyCollectionValue(item: ItemData): string | undefined {
	const legacyCollection = (item as ItemData & { collection?: string }).collection;
	return typeof legacyCollection === 'string' && legacyCollection.length > 0 ? legacyCollection : undefined;
}

function normalizeItemCollections(item: ItemData): string[] {
	if (Array.isArray(item.collections)) {
		return item.collections
			.map((collection) => (typeof collection === 'string' ? collection : collection?.id))
			.filter(
				(collectionId): collectionId is string => typeof collectionId === 'string' && collectionId.length > 0
			);
	}

	const legacyCollection = getLegacyCollectionValue(item);
	return legacyCollection ? [legacyCollection] : [];
}

function attachItemToCollections(item: ItemData, collections: Map<string, Collection>): ItemData {
	const normalizedCollections = normalizeItemCollections(item);
	if (normalizedCollections.length === 0) {
		item.collections = [];
		return item;
	}

	item.collections = normalizedCollections.map((collectionId) => {
		const populated = populateCollection(collectionId, collections);
		const items = Array.isArray(populated.items) ? populated.items : [];
		if (!items.includes(item.slug)) {
			items.push(item.slug);
		}
		populated.items = items;
		populated.item_count = items.length;
		return populated;
	});

	return item;
}

// Return type for fetchItems function
interface FetchItemsResult {
	total: number;
	items: ItemData[];
	categories: Category[];
	tags: Tag[];
	collections: Collection[];
}

function sanitizeComparisonMarkdownForMdx(markdown: string): string {
	// AI-generated comparison markdown occasionally includes raw HTML-like tags that break MDX compilation.
	// Comparisons do not rely on HTML, so escape tag-shaped fragments before rendering.
	return markdown.replace(/<[^>\n]+>/g, (match) => match.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
}

async function fetchComparisons(): Promise<FetchComparisonsResult> {
	const { ensureContentAvailable } = await import('./lib');
	await ensureContentAvailable();

	const contentPath = getContentPath();
	const comparisonsDir = path.join(contentPath, 'comparisons');

	if (!(await dirExists(comparisonsDir))) {
		return { total: 0, comparisons: [] };
	}

	try {
		const entries = await fsp.readdir(comparisonsDir, { withFileTypes: true });
		const directoryEntries = entries.filter((entry) => entry.isDirectory());
		const comparisons = (
			await mapWithConcurrency(directoryEntries, FS_CONCURRENCY, async (entry) => {
				const slug = sanitizeFilename(entry.name);
				const ymlPath = path.join(comparisonsDir, slug, `${slug}.yml`);
				try {
					const raw = await safeReadFile(ymlPath, comparisonsDir);
					return normalizeComparisonData(yaml.parse(raw), slug);
				} catch (error) {
					console.error(`Failed to load comparison ${slug}:`, error);
					return null;
				}
			})
		).filter((comparison): comparison is ComparisonData => comparison !== null);

		comparisons.sort((a, b) => new Date(b.generated_at).getTime() - new Date(a.generated_at).getTime());

		return { total: comparisons.length, comparisons };
	} catch (error) {
		console.error('Failed to load comparisons:', error);
		return { total: 0, comparisons: [] };
	}
}

export async function fetchComparison(slug: string): Promise<ComparisonDetail | null> {
	const { ensureContentAvailable } = await import('./lib');
	await ensureContentAvailable();

	const contentPath = getContentPath();
	const sanitizedSlug = sanitizeFilename(slug);
	const comparisonDir = path.join(contentPath, 'comparisons', sanitizedSlug);

	if (!(await dirExists(comparisonDir))) {
		return null;
	}

	const ymlPath = path.join(comparisonDir, `${sanitizedSlug}.yml`);
	const mdPath = path.join(comparisonDir, `${sanitizedSlug}.md`);
	const extendedPath = path.join(comparisonDir, `${sanitizedSlug}-extended.md`);

	try {
		const raw = await safeReadFile(ymlPath, comparisonDir);
		const comparison = normalizeComparisonData(yaml.parse(raw), sanitizedSlug);
		if (!comparison) {
			return null;
		}
		let markdown: string | undefined;
		let extendedAnalysisMarkdown: string | undefined;

		if (await fsExists(mdPath)) {
			markdown = sanitizeComparisonMarkdownForMdx(await safeReadFile(mdPath, comparisonDir));
		}

		if (await fsExists(extendedPath)) {
			extendedAnalysisMarkdown = await safeReadFile(extendedPath, comparisonDir);
		}

		return { comparison, markdown, extendedAnalysisMarkdown };
	} catch (error) {
		console.error(`Failed to load comparison ${sanitizedSlug}:`, error);
		return null;
	}
}

// IN-MEMORY CACHE INFRASTRUCTURE
// These caches avoid repeated filesystem reads and are invalidated on Git sync

// In-memory cache for fetchItems to avoid repeated filesystem reads
// Cache is invalidated intelligently based on directory modification time
const fetchItemsCache = contentCacheState().fetchItems;

const FETCH_ITEMS_CACHE_TTL = 600000; // 10 minutes in milliseconds
const CONTENT_CACHE_ENABLED = process.env.NODE_ENV !== 'development';

// Directory metadata cache: the per-locale categories, tags and collections,
// re-read when the data directory's mtime changes or the TTL runs out.
// Stores: { mtime: number, categories, tags, collections }
type DirectoryCache = {
	mtime: number;
	categories: Map<string, Category>;
	tags: Map<string, Tag>;
	collections: Map<string, Collection>;
	timestamp: number;
};

const directoryCache = contentCacheState().directories;
const DIRECTORY_CACHE_TTL = 600000; // 10 minutes in milliseconds

/**
 * Copy of a category/tag/collection entry, including its array fields:
 * populate() pushes item slugs into `collection.items`, which must never
 * reach the cached parsed YAML or the cached directory maps.
 */
function cloneCollectionEntry<T extends object>(entry: T): T {
	const copy = { ...entry } as Record<string, unknown>;
	for (const [key, value] of Object.entries(copy)) {
		if (Array.isArray(value)) copy[key] = [...value];
	}
	return copy as T;
}

function cloneCollectionMap<T extends object>(source: Map<string, T>): Map<string, T> {
	return new Map(Array.from(source.entries()).map(([k, v]) => [k, cloneCollectionEntry(v)]));
}

// Parsed base item YAML shared by every locale and option set (Spec 061).
// `clearFetchItemsCache()` drops its snapshot; parsed files are re-validated
// by mtime/size, so a cleared cache costs a readdir + stat per item, not a re-parse.
const itemFileCache = contentCacheState().itemFiles;

// Separate caches for categories and tags (used by fetchItem)
const categoriesCache = contentCacheState().categories;
const tagsCache = contentCacheState().tags;
const METADATA_CACHE_TTL = 600000; // 10 minutes in milliseconds
// Repository repair state (in-flight repair, last repaired set of YAML-less directories): see fetchItemsImpl.
const repairState = contentCacheState().repair;

async function getContentRevision(): Promise<string> {
	const { ensureContentAvailable } = await import('./lib');
	await ensureContentAvailable();

	const contentPath = getContentPath();

	// Loose, packed or detached HEAD. Falls through to filesystem metadata for non-git content.
	const gitRevision = await readGitHeadRevision(contentPath);
	if (gitRevision) {
		return gitRevision;
	}

	try {
		const [dataStat, configStat] = await Promise.all([
			fsp.stat(path.join(contentPath, 'data')).catch(() => null),
			Promise.all(getContentConfigPaths(contentPath).map((configPath) => fsp.stat(configPath).catch(() => null)))
		]);
		const configMtime = configStat.reduce((latest, stat) => Math.max(latest, stat?.mtimeMs ?? 0), 0);
		return `fs:${dataStat?.mtimeMs ?? 0}:${configMtime}`;
	} catch {
		return 'missing';
	}
}

/**
 * Clear the in-memory fetchItems cache
 * Called when content is synced from Git repository
 * Now uses smart invalidation: only clears if directory actually changed
 */
export async function clearFetchItemsCache() {
	// Clear the results cache
	fetchItemsCache.clear();

	// Clear directory metadata cache to force re-check on next access
	// This allows detecting if Git sync actually changed files
	directoryCache.clear();

	// Drop the shared item snapshot. Parsed item files are kept and re-validated
	// by mtime/size on the next walk, so unchanged items are not parsed again.
	itemFileCache.invalidate();

	// Walks still running from before this clear must not store their (old) results
	// over the ones built after it, e.g. by the post-sync warm-up.
	contentCacheState().generation++;

	// Clear categories and tags caches
	categoriesCache.clear();
	tagsCache.clear();

	// Also clear single-flight in-flight map. Otherwise a sync that overlaps
	// an already-running `fetchItemsImpl` would let the next post-sync
	// request join that pre-sync promise and receive stale data — defeating
	// cache-invalidation semantics in exactly the window users care about
	// (right after a content push). Clearing here doesn't cancel the
	// in-flight promise itself; it just means new requests start a fresh
	// fetch that sees the post-sync filesystem state.
	// Caught by Codex review on PR #773.
	inFlightFetches.clear();

	console.log('[CACHE] In-memory fetchItems, directory, categories, in-flight, and tags caches cleared');
}

/** @returns `true` when the repository was pulled or cloned (and the caches cleared). */
async function repairContentRepositoryAfterMissingItems(): Promise<boolean> {
	if (!process.env.DATA_REPOSITORY) {
		return false;
	}

	if (!repairState.promise) {
		repairState.promise = (async () => {
			console.warn('[CONTENT] Missing item YAML files detected; attempting repository repair before returning listings.');
			const { trySyncRepository } = await import('./repository');
			const synced = await trySyncRepository();
			if (synced) {
				await clearFetchItemsCache();
			}
			return synced;
		})().finally(() => {
			repairState.promise = null;
		});
	}

	return repairState.promise;
}

/**
 * In-flight `fetchItems` calls keyed by serialized options. When multiple
 * concurrent renders ask for the same listing (typical under crawler load
 * on a multi-locale demo: 50+ requests for `/<locale>/...` arriving within
 * a second), only the first one performs the ~1000-item filesystem walk.
 * The others share its promise and return as soon as it resolves.
 *
 * Without this, every concurrent render runs its own walk; even with
 * `FS_CONCURRENCY=8` per call, 50 concurrent calls = 400 in-flight fd
 * reads → guaranteed EMFILE on serverless runtimes. With it, the global
 * concurrent fd budget is bounded by `FS_CONCURRENCY × 1` regardless of
 * burst size.
 *
 * The map is never larger than the number of distinct cache keys that
 * happen to be in flight at once — typically 1 per locale, freed in
 * `finally` blocks below — so it doesn't grow unboundedly.
 */
const inFlightFetches = contentCacheState().inFlight;

export async function fetchItems(options: FetchOptions = {}, repairAttempted = false): Promise<FetchItemsResult> {
	// Create cache key from options
	const cacheKey = JSON.stringify(options);

	// Check in-memory cache first
	if (CONTENT_CACHE_ENABLED) {
		const cached = fetchItemsCache.get(cacheKey);

		if (cached && Date.now() - cached.timestamp < FETCH_ITEMS_CACHE_TTL) {
			console.log('[CACHE] Returning cached fetchItems result for:', cacheKey);
			// Mark as most recently used (Map keeps insertion order; see LISTING_CACHE_MAX_ENTRIES).
			fetchItemsCache.delete(cacheKey);
			fetchItemsCache.set(cacheKey, cached);
			return cached.data;
		}

		// Single-flight: if a fetch is already running for this key, share it.
		// Critical for serverless fd-budget survival under crawler bursts —
		// see the comment on `inFlightFetches` above.
		const inFlight = inFlightFetches.get(cacheKey);
		if (inFlight) {
			console.log('[CACHE] Joining in-flight fetchItems for:', cacheKey);
			return inFlight;
		}
	}

	const fetchPromise = fetchItemsImpl(options, repairAttempted);
	// Register before the first await so concurrent callers see it. The
	// register/cleanup happens regardless of `CONTENT_CACHE_ENABLED` to
	// prevent stampedes in dev too — the safety value is independent of
	// result caching.
	inFlightFetches.set(cacheKey, fetchPromise);
	try {
		return await fetchPromise;
	} finally {
		// Only the owner removes its entry: a cache invalidation can clear the map and a newer
		// read for the same key register meanwhile, which must stay joinable.
		if (inFlightFetches.get(cacheKey) === fetchPromise) {
			inFlightFetches.delete(cacheKey);
		}
	}
}

async function fetchItemsImpl(options: FetchOptions = {}, repairAttempted = false): Promise<FetchItemsResult> {
	// Cache key is recomputed here for the post-fetch cache write below.
	const cacheKey = JSON.stringify(options);
	const generation = contentCacheState().generation;

	// Ensure content is available (copies from build to runtime on Vercel)
	const { ensureContentAvailable, dirExists } = await import('./lib');
	await ensureContentAvailable();

	// Repository sync now handled by background sync manager (lib/services/sync-service.ts)
	const dest = path.join(getContentPath(), 'data');

	// Check if the data directory exists before trying to read it
	// This prevents ENOENT errors when DATA_REPOSITORY is not configured
	if (!(await dirExists(dest))) {
		console.warn('[CONTENT] Data directory does not exist:', dest);
		return {
			total: 0,
			items: [],
			categories: [],
			tags: [],
			collections: []
		};
	}

	/// Smart directory caching
	// Instead of reading the directory on every call, cache the file list and metadata
	// Only re-read if directory modification time changed

	const dirCacheKey = `${dest}:${options.lang || 'en'}`;
	let categories: Map<string, Category>;
	let tags: Map<string, Tag>;
	let collections: Map<string, Collection>;

	// Check if we have cached directory metadata
	const cachedDir = directoryCache.get(dirCacheKey);

	// Get current directory modification time
	const dirStat = await fsp.stat(dest);
	const currentMtime = dirStat.mtimeMs;

	// Use cached directory data if:
	// 1. Cache exists
	// 2. Directory hasn't been modified (mtime unchanged)
	// 3. Cache is still fresh (within TTL)
	if (
		CONTENT_CACHE_ENABLED &&
		cachedDir &&
		cachedDir.mtime === currentMtime &&
		Date.now() - cachedDir.timestamp < DIRECTORY_CACHE_TTL
	) {
		console.log('[CACHE] Using cached directory metadata for:', dirCacheKey);
		// Deep clone Maps to prevent mutation of cached data by populate() functions
		categories = cloneCollectionMap(cachedDir.categories);
		tags = cloneCollectionMap(cachedDir.tags);
		collections = cloneCollectionMap(cachedDir.collections);
	} else {
		// Directory changed, or cache expired - read from filesystem
		console.log('[CACHE] Reading directory metadata from filesystem:', dirCacheKey);
		categories = await readCategories(options);
		tags = await readTags(options);
		collections = await readCollections(options);

		// Store in directory cache. Store copies: populate() below increments `count` on the
		// maps this call uses, and a cached map that was counted once made the next option set
		// for the same locale (e.g. `{ lang, sortTags }` on the tags pages) count every item twice.
		if (CONTENT_CACHE_ENABLED) {
			directoryCache.set(dirCacheKey, {
				mtime: currentMtime,
				categories: cloneCollectionMap(categories),
				tags: cloneCollectionMap(tags),
				collections: cloneCollectionMap(collections),
				timestamp: Date.now()
			});
			console.log('[CACHE] Stored directory metadata in cache for:', dirCacheKey);
		}
	}

	// The base item YAML is the same for every locale: read and parse it once,
	// shared by all locales and option sets, and re-validated by mtime/size
	// (Spec 061). Each call below only copies the parsed items and overlays the
	// locale's translation files.
	const snapshot = await itemFileCache.getSnapshot(dest, {
		dirMtimeMs: currentMtime,
		maxAgeMs: DIRECTORY_CACHE_TTL,
		reuse: CONTENT_CACHE_ENABLED
	});
	const files = snapshot.slugs;

	for (const slug of snapshot.missing) {
		if (!missingItemWarnings.has(slug)) {
			missingItemWarnings.add(slug);
			console.warn(`[CONTENT] Skipping item directory with no YAML file: ${slug}`);
		}
	}
	const missingItemDataCount = snapshot.missing.length;

	const lang = options.lang && options.lang !== 'en' ? options.lang : null;
	if (lang && !validateLanguageCode(lang)) {
		console.warn(`[CONTENT] Invalid language code "${lang}" (ignoring translations).`);
	}
	const translationLang = lang && validateLanguageCode(lang) ? lang : null;

	// IO errors (EMFILE, ENOMEM, EACCES, etc.) used to silently drop items, which
	// produced "few items rendered" symptoms during fd-pressure incidents. Track
	// them separately so we can fail loud and refuse to serve a partial listing.
	// See Spec 019, `docs/performance/content-loading.md`.
	const ioErrors: Array<{ slug: string; error: unknown }> = [...snapshot.ioErrors];
	// Slugs of the items skipped as not public: collections.yml can name them too (see below).
	const hiddenSlugs = new Set<string>();
	const itemsResults = await mapWithConcurrency(files, FS_CONCURRENCY, async (slug) => {
		const entry = snapshot.entries.get(slug);
		if (!entry || !entry.item) {
			// Missing YAML, IO error (both counted above) or a file that failed to parse.
			return null;
		}
		// Draft, pending, rejected and soft-deleted items are not public. Skipped before the
		// tags, categories and collections below count them (T-2846).
		if (!isPubliclyVisibleItem(entry.item)) {
			hiddenSlugs.add(slug);
			if (typeof entry.item.slug === 'string') hiddenSlugs.add(entry.item.slug);
			return null;
		}
		try {
			// Shallow copy: the parsed base item is shared by every locale. Fields replaced
			// below (tags, category, collections, translated fields) get new values on the copy.
			const item: ItemData = { ...entry.item };

			if (translationLang) {
				const translation = await itemFileCache.readTranslation(entry, translationLang);
				if (translation && typeof translation === 'object') Object.assign(item, translation);
			}

			if (Array.isArray(item.tags)) {
				item.tags = item.tags.map((tag) => populateTag(tag, tags));
			}

			attachItemToCollections(item, collections);

			if (Array.isArray(item.category)) {
				item.category = item.category.map((cat) => populateCategory(cat, categories));
			} else {
				item.category = populateCategory(item.category, categories);
			}

			return item;
		} catch (error) {
			ioErrors.push({ slug, error });
			console.error(`Failed to load item ${slug}:`, error);
			return null;
		}
	});
	for (const { slug, error } of snapshot.ioErrors) {
		console.error(`Failed to load item ${slug}:`, error);
	}
	const items = itemsResults.filter((item): item is NonNullable<typeof item> => item !== null);

	// Threshold-based partial-listing handling. The Spec 019 first cut threw
	// on *any* IO error, which under steady fd pressure produced a
	// cascading-500 death spiral (every render that hit a single transient
	// EMFILE 500'd, the lambda kept the broken instance for retries, and
	// demo.ever.works hung entirely).
	//
	// New behaviour:
	//   - failure rate >= FAIL_LOUD_THRESHOLD: hard fail (loud, alertable).
	//   - failure rate <  FAIL_LOUD_THRESHOLD: log loudly, return partial.
	//
	// Combined with the in-flight dedup above, single-item EMFILE during
	// load can no longer sink the whole listing — the listing renders
	// slightly shorter but the site stays up, and the error log still
	// surfaces the problem.
	if (ioErrors.length > 0) {
		const failRate = files.length > 0 ? ioErrors.length / files.length : 0;
		const sample = ioErrors.slice(0, 3).map((e) => {
			const msg = e.error instanceof Error ? e.error.message : String(e.error);
			return `${e.slug}: ${msg}`;
		});
		const pct = (failRate * 100).toFixed(1);
		const threshPct = (FAIL_LOUD_THRESHOLD * 100).toFixed(0);
		if (failRate >= FAIL_LOUD_THRESHOLD) {
			throw new Error(
				`[CONTENT] fetchItems failed for ${ioErrors.length} of ${files.length} item(s) ` +
					`(${pct}%, at or above ${threshPct}% threshold); ` +
					`refusing to return partial listing. Samples: ${sample.join('; ')}`
			);
		}
		console.error(
			`[CONTENT] fetchItems: ${ioErrors.length} of ${files.length} item(s) failed ` +
				`(${pct}%, below ${threshPct}% threshold); returning partial listing. ` +
				`Samples: ${sample.join('; ')}`
		);
	}

	// Repair once per distinct set of YAML-less directories. Without this, a directory
	// the repository itself leaves without a YAML file (for example an emptied item folder
	// a pull did not remove) made EVERY listing walk sync the repo and wipe every
	// locale's caches, so no cache ever stayed warm (Spec 061).
	// Recorded only after a repair whose pull or clone ran, so walks that start meanwhile
	// join the running repair (and return repaired data), and a repair whose sync failed
	// or was skipped (too soon after the last pull) is tried again by a later walk.
	const missingSignature = `${dest}|${[...snapshot.missing].sort().join('|')}`;
	if (missingItemDataCount === 0) {
		// Repaired (or never broken): the same set appearing again later gets a new repair.
		repairState.lastSignature = null;
	}
	if (
		missingItemDataCount > 0 &&
		!repairAttempted &&
		missingSignature !== repairState.lastSignature &&
		(await repairContentRepositoryAfterMissingItems())
	) {
		repairState.lastSignature = missingSignature;
		// Recurse into the impl directly. Calling the public `fetchItems`
		// here would deadlock — the single-flight map still has our own
		// promise registered for this key, so we'd `await` ourselves.
		return fetchItemsImpl(options, true);
	}

	// A collection's `items` start from collections.yml, where the admin "assign items" action
	// stores every slug it was given, unpublished ones included, and its `item_count` with them.
	// Drop the hidden slugs, or /collections and the collection pages still carry their slugs
	// and count them (T-2846). Assign a new array: the cached maps must not change.
	if (hiddenSlugs.size > 0) {
		for (const collection of collections.values()) {
			if (!Array.isArray(collection.items)) continue;
			const visible = collection.items.filter((itemSlug) => !hiddenSlugs.has(itemSlug));
			if (visible.length !== collection.items.length) {
				collection.items = visible;
				collection.item_count = visible.length;
			}
		}
	}

	const tagsArray = Array.from(tags.values());
	const sortedTags = options.sortTags ? tagsArray.sort((a, b) => a.name.localeCompare(b.name)) : tagsArray;

	const result = {
		total: items.length,
		items: items.sort((a, b) => {
			if (a.featured && !b.featured) return -1;
			if (!a.featured && b.featured) return 1;
			// Cache rehydration leaves updatedAt a string, and an undated item has none:
			// itemDateMs reads both, and an undated item sorts as the oldest.
			return itemDateMs(b.updatedAt) - itemDateMs(a.updatedAt);
		}),
		categories: Array.from(categories.values()),
		tags: sortedTags,
		collections: Array.from(collections.values())
	};

	// Store in cache: not a partial listing (IO errors below the fail-loud threshold),
	// so the missing items are retried on the next call, and not a result from before
	// a clearFetchItemsCache() that ran meanwhile.
	if (CONTENT_CACHE_ENABLED && ioErrors.length === 0 && generation === contentCacheState().generation) {
		// Age from the snapshot the result was built from, so a listing is never older
		// than the TTL (an older snapshot reused by a new option set would otherwise
		// stretch it to twice the TTL).
		fetchItemsCache.delete(cacheKey);
		fetchItemsCache.set(cacheKey, { data: result, timestamp: snapshot.createdAt });
		// Least recently used first: drop the oldest entries beyond the cap.
		for (const key of fetchItemsCache.keys()) {
			if (fetchItemsCache.size <= LISTING_CACHE_MAX_ENTRIES) break;
			fetchItemsCache.delete(key);
		}
		console.log('[CACHE] Stored fetchItems result in cache for:', cacheKey);
	}

	return result;
}

// Cache for similarity calculations to avoid recomputing
const similarityCache = new Map<string, { data: SimilarItem[]; timestamp: number; ttl: number }>();

// Cache TTL in milliseconds (5 minutes)
const CACHE_TTL = 5 * 60 * 1000;

/**
 * Generates cache key for similarity calculations
 * @param currentItem - Current item data
 * @param maxResults - Maximum results
 * @param options - Fetch options
 * @returns string - Cache key
 */
function generateCacheKey(currentItem: ItemData, maxResults: number, options: FetchOptions): string {
	const optionsHash = JSON.stringify(options);
	return `${currentItem.slug}_${maxResults}_${optionsHash}`;
}

/**
 * Checks if cached data is still valid
 * @param timestamp - Cache timestamp
 * @param ttl - Time to live
 * @returns boolean - True if cache is valid
 */
function isCacheValid(timestamp: number, ttl: number): boolean {
	return Date.now() - timestamp < ttl;
}

/**
 * Cleans expired cache entries
 */
function cleanExpiredCache(): void {
	for (const [key, value] of similarityCache.entries()) {
		if (!isCacheValid(value.timestamp, value.ttl)) {
			similarityCache.delete(key);
		}
	}
}

/**
 * Fetches similar items by slug with caching and advanced optimizations
 * @param currentItem - The current item to find similarities for
 * @param maxResults - Maximum number of similar items to return
 * @param options - Fetch options for filtering
 * @param useCache - Whether to use caching (default: true)
 * @returns Promise<SimilarItem[]> - Array of similar items with scores
 */
export async function fetchSimilarItems(
	currentItem: ItemData,
	maxResults: number = 6,
	options: FetchOptions = {},
	useCache: boolean = true
): Promise<SimilarItem[]> {
	const startTime = performance.now();

	// Clean expired cache entries periodically
	if (Math.random() < 0.1) {
		// 10% chance to clean cache
		cleanExpiredCache();
	}

	if (!currentItem.tags?.length && !currentItem.category) {
		return [];
	}

	// Validate input parameters
	if (!currentItem.slug) {
		return [];
	}

	if (maxResults <= 0) {
		maxResults = 6;
	}

	// Check cache if enabled
	if (useCache) {
		const cacheKey = generateCacheKey(currentItem, maxResults, options);
		const cached = similarityCache.get(cacheKey);

		if (cached && isCacheValid(cached.timestamp, cached.ttl)) {
			const cacheDuration = performance.now() - startTime;
			updatePerformanceMetrics(cacheDuration, true);
			return cached.data;
		}
	}

	let items: ItemData[];
	try {
		const result = await fetchItems(options);
		items = result.items;
	} catch {
		const errorDuration = performance.now() - startTime;
		updatePerformanceMetrics(errorDuration, false);
		return [];
	}

	if (!items || items.length === 0) {
		const emptyDuration = performance.now() - startTime;
		updatePerformanceMetrics(emptyDuration, false);
		return [];
	}

	const currentTags = normalizeTags(currentItem.tags);
	const currentCategories = normalizeCategories(currentItem.category);

	// Calculate similarity scores efficiently with performance monitoring
	const similarItems = items
		.filter((item) => {
			// Filter out current item and invalid slugs
			return item.slug && item.slug !== currentItem.slug;
		})
		.map((item) => {
			const itemTags = normalizeTags(item.tags);
			const itemCategories = normalizeCategories(item.category);

			const commonTags = calculateCommonElements(currentTags, itemTags);
			const commonCategories = calculateCommonElements(currentCategories, itemCategories);

			const score = calculateSimilarityScore(
				commonTags,
				commonCategories,
				currentTags.length,
				currentCategories.length
			);

			return {
				item,
				score,
				commonTags,
				commonCategories,
				similarityPercentage: Math.round(score * 100),
				metadata: {
					itemTagsCount: itemTags.length,
					itemCategoriesCount: itemCategories.length,
					hasCommonTags: commonTags > 0,
					hasCommonCategories: commonCategories > 0
				}
			};
		})
		.filter((result) => result.score > 0) // Only include items with positive similarity
		.sort((a, b) => {
			// Primary sort by score, secondary by common elements count
			if (Math.abs(a.score - b.score) < 0.001) {
				const aTotal = a.commonTags + a.commonCategories;
				const bTotal = b.commonTags + b.commonCategories;
				return bTotal - aTotal;
			}
			return b.score - a.score;
		})
		.slice(0, maxResults); // Limit results

	const totalDuration = performance.now() - startTime;

	// Cache the results if caching is enabled
	if (useCache && similarItems.length > 0) {
		const cacheKey = generateCacheKey(currentItem, maxResults, options);
		similarityCache.set(cacheKey, {
			data: similarItems,
			timestamp: Date.now(),
			ttl: CACHE_TTL
		});
	}

	// Update performance metrics
	updatePerformanceMetrics(totalDuration, false);

	return similarItems;
}

/**
 * Normalizes tags to an array of strings for consistent comparison
 * @param tags - Tags in various formats
 * @returns string[] - Normalized array of tag names
 */
function normalizeTags(tags: any): string[] {
	if (!tags) return [];

	if (Array.isArray(tags)) {
		return tags
			.filter((tag) => tag) // Remove null/undefined
			.map((tag) => (typeof tag === 'string' ? tag : tag?.name))
			.filter(Boolean) // Remove empty strings
			.map((tag) => tag.toLowerCase().trim()); // Normalize case and trim
	}

	// Single tag
	const tagName = typeof tags === 'string' ? tags : tags?.name;
	return tagName ? [tagName.toLowerCase().trim()] : [];
}

/**
 * Normalizes categories to an array of strings for consistent comparison
 * @param category - Category in various formats
 * @returns string[] - Normalized array of category names
 */
function normalizeCategories(category: any): string[] {
	if (!category) return [];

	if (Array.isArray(category)) {
		return category
			.filter((cat) => cat) // Remove null/undefined
			.map((cat) => (typeof cat === 'string' ? cat : cat?.name))
			.filter(Boolean) // Remove empty strings
			.map((cat) => cat.toLowerCase().trim()); // Normalize case and trim
	}

	// Single category
	const catName = typeof category === 'string' ? category : category?.name;
	return catName ? [catName.toLowerCase().trim()] : [];
}

/**
 * Calculates the number of common elements between two arrays
 * Uses Set for O(1) lookup performance
 * @param array1 - First array
 * @param array2 - Second array
 * @returns number - Count of common elements
 */
function calculateCommonElements(array1: string[], array2: string[]): number {
	if (!array1.length || !array2.length) return 0;

	// Use Set for O(1) lookup performance
	const set1 = new Set(array1);
	return array2.filter((item) => set1.has(item)).length;
}

/**
 * Calculates weighted similarity score with advanced normalization
 * @param commonTags - Number of common tags
 * @param commonCategories - Number of common categories
 * @param totalTags - Total tags in current item
 * @param totalCategories - Total categories in current item
 * @returns number - Similarity score between 0 and 1
 */
function calculateSimilarityScore(
	commonTags: number,
	commonCategories: number,
	totalTags: number,
	totalCategories: number
): number {
	const tagWeight = 0.6;
	const categoryWeight = 0.4;

	// Normalize by the maximum of tags or categories to avoid division by zero
	const maxTotal = Math.max(totalTags, totalCategories, 1);

	// Calculate individual scores
	const tagScore = (commonTags * tagWeight) / maxTotal;
	const categoryScore = (commonCategories * categoryWeight) / maxTotal;

	// Combine scores and ensure they don't exceed 1
	const combinedScore = tagScore + categoryScore;

	// Apply logarithmic scaling for better distribution of scores
	const scaledScore = Math.log1p(combinedScore * 9) / Math.log(10);

	return Math.min(scaledScore, 1);
}

// CACHED METADATA HELPERS
// These helpers provide cached access to categories and tags for individual
// item fetching, avoiding repeated filesystem reads

/**
 * Get categories with in-memory caching
 * Used by fetchItem() to avoid repeated filesystem reads
 */
async function getCachedCategoriesInternal(options: FetchOptions = {}): Promise<Map<string, Category>> {
	const locale = options.lang || 'en';
	const cacheKey = `categories:${locale}`;

	// Check cache
	const cached = categoriesCache.get(cacheKey);
	if (cached && Date.now() - cached.timestamp < METADATA_CACHE_TTL) {
		console.log('[CACHE] Using cached categories for:', locale);
		// Deep clone to prevent mutation of cached data by populate() functions
		return new Map(Array.from(cached.data.entries()).map(([k, v]) => [k, { ...v }]));
	}

	// Cache miss - read from filesystem
	console.log('[CACHE] Reading categories from filesystem for:', locale);
	const categories = await readCategories(options);

	// Store in cache
	categoriesCache.set(cacheKey, {
		data: categories,
		timestamp: Date.now()
	});

	return categories;
}

/**
 * Get tags with in-memory caching
 * Used by fetchItem() to avoid repeated filesystem reads
 */
async function getCachedTagsInternal(options: FetchOptions = {}): Promise<Map<string, Tag>> {
	const locale = options.lang || 'en';
	const cacheKey = `tags:${locale}`;

	// Check cache
	const cached = tagsCache.get(cacheKey);
	if (cached && Date.now() - cached.timestamp < METADATA_CACHE_TTL) {
		console.log('[CACHE] Using cached tags for:', locale);
		// Deep clone to prevent mutation of cached data by populate() functions
		return new Map(Array.from(cached.data.entries()).map(([k, v]) => [k, { ...v }]));
	}

	// Cache miss - read from filesystem
	console.log('[CACHE] Reading tags from filesystem for:', locale);
	const tags = await readTags(options);

	// Store in cache
	tagsCache.set(cacheKey, {
		data: tags,
		timestamp: Date.now()
	});

	return tags;
}

export async function fetchItem(slug: string, options: FetchOptions = {}) {
	// Ensure content is available (copies from build to runtime on Vercel)
	const { ensureContentAvailable } = await import('./lib');
	await ensureContentAvailable();

	// Sanitize slug to prevent path traversal attacks
	const sanitizedSlug = sanitizeFilename(slug);

	// Additional validation for slug format (alphanumeric, hyphens, underscores only)
	if (!isItemSlug(sanitizedSlug)) {
		throw new Error(`Invalid slug format: ${slug}`);
	}

	const dataDir = path.join('data', sanitizedSlug);
	const base = getContentPath();
	const metaPath = path.join(base, dataDir);

	// Validate that the constructed paths are safe
	validatePath(metaPath, base);
	const mdxPath = path.join(base, dataDir, `${sanitizedSlug}.mdx`);
	const mdPath = path.join(base, dataDir, `${sanitizedSlug}.md`);

	// Validate that the constructed paths are safe
	validatePath(mdxPath, path.join(base, dataDir));
	validatePath(mdPath, path.join(base, dataDir));

	// Use cached categories and tags to avoid repeated filesystem reads
	const categories = await getCachedCategoriesInternal(options);
	const tags = await getCachedTagsInternal(options);

	try {
		// IO errors (EMFILE, EIO, ...) propagate: `null` means "no such item", and the cached
		// item page answers 404 for it. A transient read failure must instead fail the render,
		// so ISR keeps the last good page (Spec 061).
		const meta = await parseItem(metaPath, `${sanitizedSlug}.yml`, undefined, { throwIoErrors: true });
		// A draft, pending, rejected or soft-deleted item has no public page: the page answers 404
		// and its metadata is noindex (T-2846). The base YAML decides, not a translation.
		if (!meta || !isPubliclyVisibleItem(meta)) {
			return null;
		}
		if (options.lang && options.lang !== 'en') {
			// Validate language code to prevent path traversal
			if (!validateLanguageCode(options.lang)) {
				throw new Error(`Invalid language code: ${options.lang}`);
			}
			console.log('fetching translation', sanitizedSlug, options.lang);
			const translation = await parseTranslation(metaPath, `${sanitizedSlug}.${options.lang}.yml`, {
				throwIoErrors: true
			});
			if (translation) Object.assign(meta, translation);
		}

		if (Array.isArray(meta.tags)) {
			meta.tags = meta.tags.map((tag) => populateTag(tag, tags));
		}

		if (Array.isArray(meta.category)) {
			meta.category = meta.category.map((cat) => populateCategory(cat, categories));
		} else {
			meta.category = populateCategory(meta.category, categories);
		}

		let langMdxPath = null;
		let langMdPath = null;

		if (options.lang) {
			// Validate language code to prevent path traversal
			if (!validateLanguageCode(options.lang)) {
				throw new Error(`Invalid language code: ${options.lang}`);
			}
			langMdxPath = path.join(base, dataDir, `${sanitizedSlug}.${options.lang}.mdx`);
			langMdPath = path.join(base, dataDir, `${sanitizedSlug}.${options.lang}.md`);

			// Validate that the constructed paths are safe
			validatePath(langMdxPath, path.join(base, dataDir));
			validatePath(langMdPath, path.join(base, dataDir));
		}

		let contentPath = null;
		if (langMdxPath && (await fsExists(langMdxPath))) {
			contentPath = langMdxPath;
		} else if (langMdPath && (await fsExists(langMdPath))) {
			contentPath = langMdPath;
		} else if (await fsExists(mdxPath)) {
			contentPath = mdxPath;
		} else if (await fsExists(mdPath)) {
			contentPath = mdPath;
		}

		if (!contentPath) {
			return { meta };
		}

		// Use secure file reading function that validates path and prevents traversal
		try {
			const content = await safeReadFile(contentPath, base);
			return { meta, content };
		} catch (contentError) {
			console.warn(`Failed to load content file for ${sanitizedSlug}:`, contentError);

			// Fallback: try to use markdown field from YAML if available
			if (meta.markdown) {
				console.log(`Using markdown field from YAML for ${sanitizedSlug}`);
				return { meta, content: meta.markdown };
			}

			// Return item with meta but no content, so the page can still render
			return { meta, content: null };
		}
	} catch (error) {
		console.error(`Failed to load item ${sanitizedSlug}:`, error);
		if (isIoError(error)) {
			throw error;
		}
		return null;
	}
}

function eqID(value: string | { id: string }, id: string) {
	const valueId = typeof value === 'string' ? value : value?.id;
	if (!valueId || !id) {
		return false;
	}
	// Case-insensitive comparison to match URL encoding behavior
	return valueId.toLowerCase() === id.toLowerCase();
}

export async function fetchByCategory(raw: string, options: FetchOptions = {}) {
	const category = decodeURI(raw);
	const { categories, items, tags } = await fetchItems(options);

	const filteredItems = items.filter((item) => {
		if (Array.isArray(item.category)) {
			return item.category.some((c) => eqID(c, category));
		}
		return eqID(item.category, category);
	});

	const tagCountMap = new Map();
	for (const item of filteredItems) {
		if (Array.isArray(item.tags)) {
			for (const tag of item.tags) {
				const tagId = typeof tag === 'string' ? tag : tag.id;
				tagCountMap.set(tagId, (tagCountMap.get(tagId) || 0) + 1);
			}
		}
	}
	// Only include tags present in filtered items, with correct counts
	const filteredTags = Array.from(tags.values())
		.filter((tag) => tagCountMap.has(tag.id))
		.map((tag) => ({ ...tag, count: tagCountMap.get(tag.id) }));

	return {
		categories,
		tags: filteredTags,
		total: filteredItems.length,
		items: filteredItems
	};
}

export async function fetchByTag(raw: string, options: FetchOptions = {}) {
	const tag = decodeURI(raw);
	const { categories, items, total, tags } = await fetchItems(options);
	return {
		categories,
		tags,
		total,
		items: items.filter((item) => {
			if (Array.isArray(item.tags)) {
				return item.tags.some((t) => eqID(t, tag));
			}
			return false;
		})
	};
}

export async function fetchByCategoryAndTag(category: string, tag: string, options: FetchOptions = {}) {
	const { categories, items, tags } = await fetchItems(options);

	const filteredItems = items.filter((item) => {
		const belongsToCategory = Array.isArray(item.category)
			? item.category.some((c) => eqID(c, category))
			: eqID(item.category, category);

		if (!belongsToCategory) return false;

		return Array.isArray(item.tags) ? item.tags.some((t) => eqID(t, tag)) : eqID(item.tags, tag);
	});

	const originalTags = tags.map((tag) => ({
		...tag,
		count: tag.count ?? 0
	}));

	return {
		categories,
		tags: originalTags,
		total: filteredItems.length,
		items: filteredItems
	};
}

// Types for similar items
export interface SimilarItem {
	item: ItemData;
	score: number;
	commonTags: number;
	commonCategories: number;
}

// Performance metrics collection
const performanceMetrics = {
	totalCalls: 0,
	cacheHits: 0,
	averageResponseTime: 0,
	totalResponseTime: 0,
	lastCallTime: 0
};

/**
 * Updates performance metrics
 * @param responseTime - Response time in milliseconds
 * @param isCacheHit - Whether this was a cache hit
 */
function updatePerformanceMetrics(responseTime: number, isCacheHit: boolean = false): void {
	performanceMetrics.totalCalls++;
	performanceMetrics.totalResponseTime += responseTime;
	performanceMetrics.averageResponseTime = performanceMetrics.totalResponseTime / performanceMetrics.totalCalls;
	performanceMetrics.lastCallTime = Date.now();

	if (isCacheHit) {
		performanceMetrics.cacheHits++;
	}
}

/**
 * Gets performance metrics for monitoring
 * @returns Promise<object> - Performance statistics
 */
export async function getSimilarityPerformanceMetrics() {
	const cacheHitRate =
		performanceMetrics.totalCalls > 0 ? (performanceMetrics.cacheHits / performanceMetrics.totalCalls) * 100 : 0;

	return {
		totalCalls: performanceMetrics.totalCalls,
		cacheHits: performanceMetrics.cacheHits,
		cacheHitRate: cacheHitRate.toFixed(2) + '%',
		averageResponseTime: performanceMetrics.averageResponseTime.toFixed(2) + 'ms',
		totalResponseTime: performanceMetrics.totalResponseTime.toFixed(2) + 'ms',
		lastCallTime: new Date(performanceMetrics.lastCallTime).toISOString(),
		cacheSize: similarityCache.size
	};
}

/**
 * Clears performance metrics (useful for testing)
 */
export async function clearSimilarityPerformanceMetrics(): Promise<void> {
	performanceMetrics.totalCalls = 0;
	performanceMetrics.cacheHits = 0;
	performanceMetrics.averageResponseTime = 0;
	performanceMetrics.totalResponseTime = 0;
	performanceMetrics.lastCallTime = 0;
}

/**
 * Clears similarity cache (useful for testing or memory management)
 */
export async function clearSimilarityCache(): Promise<void> {
	similarityCache.clear();
	console.log('[Similarity] Cache cleared');
}

/**
 * Gets cache statistics
 * @returns Promise<object> - Cache information
 */
export async function getSimilarityCacheStats() {
	let validEntries = 0;
	let expiredEntries = 0;

	for (const [, value] of similarityCache.entries()) {
		if (isCacheValid(value.timestamp, value.ttl)) {
			validEntries++;
		} else {
			expiredEntries++;
		}
	}

	return {
		totalEntries: similarityCache.size,
		validEntries,
		expiredEntries,
		cacheTTL: CACHE_TTL / 1000 + 's'
	};
}

/**
 * Fetches static page content from .content/pages/ directory
 * @param slug - Page slug (e.g., 'privacy-policy', 'terms-of-service', 'about')
 * @param locale - Optional locale code (e.g., 'en', 'de', 'fr'). Defaults to 'en'
 * @returns Promise<{content: string, metadata: Record<string, unknown>} | null>
 */
export async function fetchPageContent(
	slug: string,
	locale: string = 'en'
): Promise<{ content: string; metadata: Record<string, unknown> } | null> {
	try {
		// Ensure content is available (copies from build to runtime on Vercel)
		const { ensureContentAvailable } = await import('./lib');
		await ensureContentAvailable();

		const base = getContentPath();
		const pagesDir = path.join(base, 'pages');

		// Sanitize inputs to prevent path traversal
		const sanitizedSlug = sanitizeFilename(slug);
		if (!validateLanguageCode(locale)) {
			throw new Error(`Invalid language code: ${locale}`);
		}

		// Check if pages directory exists
		if (!(await dirExists(pagesDir))) {
			console.warn(`Pages directory does not exist: ${pagesDir}`);
			return null;
		}

		// Try to load localized version first, then fall back to English
		const localizedPath = path.join(pagesDir, `${sanitizedSlug}.${locale}.md`);
		const defaultPath = path.join(pagesDir, `${sanitizedSlug}.en.md`);

		// Validate paths
		validatePath(localizedPath, pagesDir);
		validatePath(defaultPath, pagesDir);

		let contentPath: string | null = null;

		// Try localized version first
		if (locale !== 'en' && (await fsExists(localizedPath))) {
			contentPath = localizedPath;
		} else if (await fsExists(defaultPath)) {
			contentPath = defaultPath;
		}

		if (!contentPath) {
			const warningKey = `${sanitizedSlug}:${locale}`;
			if (!missingPageWarnings.has(warningKey) && process.env.NODE_ENV !== 'production') {
				missingPageWarnings.add(warningKey);
				console.warn(`[CONTENT] Page content not found; using route fallback: ${sanitizedSlug} (locale: ${locale})`);
			}
			return null;
		}

		// Read file content securely
		const rawContent = await safeReadFile(contentPath, base);

		// Parse frontmatter if present
		const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/;
		const match = rawContent.match(frontmatterRegex);

		let metadata: Record<string, unknown> = {};
		let content: string = rawContent;

		if (match) {
			try {
				metadata = yaml.parse(match[1]) || {};
				content = match[2];
			} catch (yamlError) {
				console.warn(`Failed to parse frontmatter for ${sanitizedSlug}:`, yamlError);
				// If frontmatter parsing fails, use the entire content
				content = rawContent;
			}
		}

		return { content, metadata };
	} catch (error) {
		console.error(`Failed to fetch page content for ${slug}:`, error);
		return null;
	}
}

/**
 * Fetch custom hero content from a markdown file
 * Supports locale-specific files (hero.en.md, hero.fr.md) with fallback
 * Parses frontmatter for theme, alignment, and background settings
 */
export async function fetchHeroContent(source: string, locale: string = 'en'): Promise<CustomHeroContent | null> {
	try {
		// Ensure content is available (copies from build to runtime on Vercel)
		const { ensureContentAvailable } = await import('./lib');
		await ensureContentAvailable();

		const base = getContentPath();

		// Normalize source path (remove leading slash if present)
		const normalizedSource = source.startsWith('/') ? source.slice(1) : source;

		// Extract directory and filename parts
		const sourceDir = path.dirname(normalizedSource);
		const sourceFile = path.basename(normalizedSource, '.md');

		// Sanitize inputs to prevent path traversal
		if (!validateLanguageCode(locale)) {
			console.warn(`[CONTENT] Invalid language code "${locale}" for fetchHeroContent()`);
			locale = 'en'; // fallback
		}

		const blocksDir = path.join(base, sourceDir);

		// Check if blocks directory exists
		if (!(await dirExists(blocksDir))) {
			console.warn(`Hero content directory does not exist: ${blocksDir}`);
			return null;
		}

		// Try locale-specific version first, then default, then base file
		const localizedPath = path.join(blocksDir, `${sourceFile}.${locale}.md`);
		const defaultPath = path.join(blocksDir, `${sourceFile}.en.md`);
		const basePath = path.join(blocksDir, `${sourceFile}.md`);

		// Validate paths
		validatePath(localizedPath, base);
		validatePath(defaultPath, base);
		validatePath(basePath, base);

		let contentPath: string | null = null;

		// Try localized version first
		if (locale !== 'en' && (await fsExists(localizedPath))) {
			contentPath = localizedPath;
		} else if (await fsExists(defaultPath)) {
			contentPath = defaultPath;
		} else if (await fsExists(basePath)) {
			contentPath = basePath;
		}

		if (!contentPath) {
			console.warn(`Hero content not found: ${source} (locale: ${locale})`);
			return null;
		}

		// Read file content securely
		const rawContent = await safeReadFile(contentPath, base);

		// Parse frontmatter if present
		const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/;
		const match = rawContent.match(frontmatterRegex);

		let frontmatter: CustomHeroFrontmatter = {};
		let content: string = rawContent;

		if (match) {
			try {
				const parsed = yaml.parse(match[1]) || {};

				// Validate frontmatter with Zod schema
				const validationResult = customHeroFrontmatterSchema.safeParse({
					background_image: parsed.background_image,
					theme: parsed.theme,
					alignment: parsed.alignment,
					min_height: parsed.min_height,
					overlay_opacity: typeof parsed.overlay_opacity === 'number' ? parsed.overlay_opacity : undefined
				});

				if (validationResult.success) {
					frontmatter = validationResult.data;
				} else {
					// Log validation errors but continue with empty frontmatter
					console.warn(
						'Invalid hero frontmatter for %s: %s',
						source,
						validationResult.error.issues.map((i) => i.message).join(', ')
					);
				}

				content = match[2];
			} catch (yamlError) {
				console.warn('Failed to parse hero frontmatter for %s:', source, yamlError);
				content = rawContent;
			}
		}

		return { content, frontmatter };
	} catch (error) {
		console.error('Failed to fetch hero content for %s:', source, error);
		return null;
	}
}

// ============================================================================
// CACHED WRAPPERS
// ============================================================================
// Listings: short-TTL unstable_cache keyed by content revision so cold starts
// don't re-walk the YAML tree. Single-item / page reads keep the longer TTL.

/**
 * A listing may only be persisted in Next's Data Cache (`unstable_cache`) if it fits the 2MB
 * per-entry ceiling. Beyond it, `unstable_cache` silently discards the entry and recomputes +
 * re-serializes the whole payload on EVERY request (`items over 2MB can not be cached`), which
 * pegs CPU on large directories. When a listing is too big we skip the persistent layer and let
 * the in-memory `fetchItemsCache` (10-min TTL, cleared on content sync) serve it instead.
 * See {@link DATA_CACHE_MAX_ITEMS}.
 */
const canPersistListing = (itemCount: number): boolean => itemCount <= DATA_CACHE_MAX_ITEMS;

export const getCachedItems = async (options: FetchOptions = {}) => {
	// Some public API routes pass `lang` from the query string. A value outside LOCALES would key its own
	// `directoryCache`, `fetchItemsCache` and Data Cache entries on every request, so it reads the
	// default locale instead (T-3050). A call without `lang` keeps its options as they are.
	if (options.lang !== undefined && !isSupportedLocale(options.lang)) {
		options = { ...options, lang: DEFAULT_LOCALE };
	}

	if (!CONTENT_CACHE_ENABLED) {
		return fetchItems(options);
	}

	// `fetchItems` is in-memory cached, so this is cheap on the hot path and lets us size-gate
	// the (2MB-capped) Data Cache layer before paying to serialize an oversized catalogue.
	const result = await fetchItems(options);
	if (!canPersistListing(result.items.length)) {
		return result;
	}

	const locale = options.lang || 'en';
	const revision = await getContentRevision();
	const optionsKey = JSON.stringify(options);
	return unstable_cache(
		async (_revision: string, _optionsKey: string) => fetchItems(options),
		['items', locale],
		{
			revalidate: CONTENT_CACHE_TTL.LISTING,
			tags: [
				CACHE_TAGS.CONTENT,
				CACHE_TAGS.ITEMS,
				CACHE_TAGS.CATEGORIES,
				CACHE_TAGS.TAGS,
				CACHE_TAGS.COLLECTIONS,
				CACHE_TAGS.ITEMS_LOCALE(locale)
			]
		}
	)(revision, optionsKey);
};

export const getCachedComparisons = async (options: FetchOptions = {}) => {
	const locale = options.lang || 'en';
	return unstable_cache(
		async () => {
			return await fetchComparisons();
		},
		['comparisons', locale],
		{
			revalidate: CONTENT_CACHE_TTL.CONTENT,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.COMPARISONS, CACHE_TAGS.COMPARISONS_LOCALE(locale)]
		}
	)();
};

export const getCachedComparison = async (slug: string, options: FetchOptions = {}) => {
	const locale = options.lang || 'en';
	return unstable_cache(
		async () => {
			return await fetchComparison(slug);
		},
		['comparison', slug, locale],
		{
			revalidate: CONTENT_CACHE_TTL.ITEM,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.COMPARISONS]
		}
	)();
};

/**
 * Cached version of fetchItem()
 * Cache key includes slug and locale
 * Tagged with CONTENT and specific ITEM tag for granular invalidation
 */
export const getCachedItem = async (slug: string, options: FetchOptions = {}) => {
	if (!CONTENT_CACHE_ENABLED) {
		return fetchItem(slug, options);
	}

	const locale = options.lang || 'en';
	const revision = await getContentRevision();
	const optionsKey = JSON.stringify(options);
	return unstable_cache(
		async (_revision: string, _optionsKey: string) => {
			return await fetchItem(slug, options);
		},
		['item', slug, locale],
		{
			revalidate: CONTENT_CACHE_TTL.ITEM,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.ITEMS, CACHE_TAGS.ITEM(slug)]
		}
	)(revision, optionsKey);
};

/**
 * Cached version of {@link fetchSimilarItems}.
 *
 * `fetchSimilarItems` is expensive on a cold path: it loads *every* item's
 * metadata via `fetchItems` and scores the whole catalogue. Its only built-in
 * cache is a per-process in-memory `Map`, which is lost on every serverless
 * cold start and is not shared across pods — so the item-detail page paid the
 * full all-items scan on each fresh instance.
 *
 * This wrapper layers Next's `unstable_cache` (the persisted Data Cache,
 * shared across instances and survivable across cold starts) on top, keyed by
 * slug + locale + maxResults and pinned to the content revision so a repo sync
 * invalidates it. We disable the inner in-memory cache (`useCache = false`)
 * here so the two layers don't double-store the same payload — `unstable_cache`
 * owns persistence and request de-duplication on this path.
 *
 * Tagged identically to {@link getCachedItem} (`CONTENT` / `ITEMS` /
 * `ITEM(slug)`) so existing revalidation hooks invalidate it for free.
 */
export const getCachedSimilarItems = async (
	currentItem: ItemData,
	maxResults: number = 6,
	options: FetchOptions = {}
): Promise<SimilarItem[]> => {
	if (!CONTENT_CACHE_ENABLED || !currentItem.slug) {
		return fetchSimilarItems(currentItem, maxResults, options);
	}

	const locale = options.lang || 'en';
	const revision = await getContentRevision();
	return unstable_cache(
		async (_revision: string) => fetchSimilarItems(currentItem, maxResults, options, false),
		['similar-items', currentItem.slug, locale, String(maxResults)],
		{
			revalidate: CONTENT_CACHE_TTL.ITEM,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.ITEMS, CACHE_TAGS.ITEM(currentItem.slug)]
		}
	)(revision);
};

/**
 * Cached version of fetchPageContent()
 * Cache key includes slug and locale
 * Tagged with CONTENT and PAGES for cache invalidation
 */
export const getCachedPageContent = async (slug: string, locale: string = 'en') => {
	return unstable_cache(
		async () => {
			return await fetchPageContent(slug, locale);
		},
		['page', slug, locale],
		{
			revalidate: CONTENT_CACHE_TTL.PAGES,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.PAGES, CACHE_TAGS.PAGE(slug)]
		}
	)();
};

/**
 * Cached version of fetchHeroContent()
 * Cache key includes source path and locale
 * Tagged with CONTENT for cache invalidation on repository sync
 */
export const getCachedHeroContent = async (source: string, locale: string = 'en') => {
	return unstable_cache(
		async () => {
			return await fetchHeroContent(source, locale);
		},
		['hero', source, locale],
		{
			revalidate: CONTENT_CACHE_TTL.PAGES,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.PAGES]
		}
	)();
};

export const getCachedItemsByCategory = async (raw: string, options: FetchOptions = {}) => {
	if (!CONTENT_CACHE_ENABLED) {
		return fetchByCategory(raw, options);
	}

	const result = await fetchByCategory(raw, options);
	if (!canPersistListing(result.items.length)) {
		return result;
	}

	const locale = options.lang || 'en';
	const revision = await getContentRevision();
	const optionsKey = JSON.stringify(options);
	return unstable_cache(
		async (_revision: string, _optionsKey: string) => fetchByCategory(raw, options),
		['items-by-category', raw, locale],
		{
			revalidate: CONTENT_CACHE_TTL.LISTING,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.ITEMS, CACHE_TAGS.CATEGORIES]
		}
	)(revision, optionsKey);
};

export const getCachedItemsByTag = async (raw: string, options: FetchOptions = {}) => {
	if (!CONTENT_CACHE_ENABLED) {
		return fetchByTag(raw, options);
	}

	const result = await fetchByTag(raw, options);
	if (!canPersistListing(result.items.length)) {
		return result;
	}

	const locale = options.lang || 'en';
	const revision = await getContentRevision();
	const optionsKey = JSON.stringify(options);
	return unstable_cache(
		async (_revision: string, _optionsKey: string) => fetchByTag(raw, options),
		['items-by-tag', raw, locale],
		{
			revalidate: CONTENT_CACHE_TTL.LISTING,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.ITEMS, CACHE_TAGS.TAGS]
		}
	)(revision, optionsKey);
};

export const getCachedItemsByCategoryAndTag = async (category: string, tag: string, options: FetchOptions = {}) => {
	if (!CONTENT_CACHE_ENABLED) {
		return fetchByCategoryAndTag(category, tag, options);
	}

	const result = await fetchByCategoryAndTag(category, tag, options);
	if (!canPersistListing(result.items.length)) {
		return result;
	}

	const locale = options.lang || 'en';
	const revision = await getContentRevision();
	const optionsKey = JSON.stringify(options);
	return unstable_cache(
		async (_revision: string, _optionsKey: string) => fetchByCategoryAndTag(category, tag, options),
		['items-by-category-tag', category, tag, locale],
		{
			revalidate: CONTENT_CACHE_TTL.LISTING,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.ITEMS, CACHE_TAGS.CATEGORIES, CACHE_TAGS.TAGS]
		}
	)(revision, optionsKey);
};

// ---------------------------------------------------------------------------
// BLOG POSTS (Spec 050 — EW-25..EW-29)
//
// Posts live in the Git-based CMS repository under `.content/posts/` (the
// folder the README has documented since 2025). Files are Markdown with YAML
// frontmatter and are named either `<slug>.<locale>.md` — the same convention
// `fetchPageContent()` uses for `.content/pages/` — or `<slug>.md` for a
// locale-neutral post.
//
// Everything below reuses this module's existing primitives on purpose:
// `ensureContentAvailable()`, `getContentPath()`, `safeReadFile()` (which
// resolves symlinks and rejects escapes from the base directory),
// `sanitizeFilename()`, `mapWithConcurrency()` and `unstable_cache`. There is
// deliberately no second content pipeline for the blog.
// ---------------------------------------------------------------------------

/** Directories searched for posts, in priority order, relative to the content root. */
const POSTS_DIR_CANDIDATES = [['posts'], ['blog', 'posts'], ['blog']] as const;

/** Sub-directory (relative to the posts dir) holding optional author profiles. */
const POSTS_AUTHORS_DIRNAME = 'authors';

/** Average adult reading speed used to estimate reading time. */
const POST_WORDS_PER_MINUTE = 200;

/** Maximum length of an excerpt derived from the body when frontmatter omits one. */
const POST_EXCERPT_LENGTH = 200;

/**
 * Matches a trailing locale segment in a post filename, e.g. the `en` in
 * `hello-world.en.md`. Deliberately strict (2-letter language, optional
 * script/region) so a slug containing dots — `next.js-tips.md` — is not
 * mistaken for a localized file.
 */
const POST_LOCALE_SUFFIX = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/;

const POST_FRONTMATTER_REGEX = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/;

interface PostFileRef {
	filename: string;
	/** Locale parsed from the filename, or an empty string for a locale-neutral file. */
	locale: string;
}

/** Parse a YAML frontmatter block, tolerating malformed YAML. */
function parsePostFrontmatter(raw: string): { metadata: Record<string, unknown>; body: string } {
	const match = raw.match(POST_FRONTMATTER_REGEX);
	if (!match) {
		return { metadata: {}, body: raw };
	}

	try {
		const parsed = yaml.parse(match[1]);
		return {
			metadata: isRecord(parsed) ? parsed : {},
			body: match[2] ?? ''
		};
	} catch (error) {
		console.warn('[CONTENT] Failed to parse post frontmatter:', error);
		return { metadata: {}, body: match[2] ?? raw };
	}
}

/**
 * URL-safe identifier for a category / tag name.
 *
 * Mirrors `slugify()` in `lib/utils.ts`; kept local rather than imported
 * because `lib/utils.ts` also carries client-side helpers and this module is
 * `server-only`.
 */
function slugifyTerm(text: string): string {
	return text
		.toLowerCase()
		.replace(/&/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/(^-|-$)/g, '');
}

/** First non-empty string value among the given frontmatter keys. */
function pickPostString(metadata: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = metadata[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
		if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
	}
	return undefined;
}

/** Normalize a frontmatter value that may be a string, an array, or a `{ name }` object. */
function pickPostTerms(metadata: Record<string, unknown>, keys: readonly string[]): PostTerm[] {
	const names: string[] = [];

	for (const key of keys) {
		const value = metadata[key];
		if (value === undefined || value === null) continue;
		const candidates = Array.isArray(value) ? value : [value];
		for (const candidate of candidates) {
			if (typeof candidate === 'string' && candidate.trim()) {
				names.push(candidate.trim());
			} else if (isRecord(candidate)) {
				const name =
					typeof candidate.name === 'string'
						? candidate.name
						: typeof candidate.id === 'string'
							? candidate.id
							: '';
				if (name.trim()) names.push(name.trim());
			}
		}
	}

	const seen = new Set<string>();
	const terms: PostTerm[] = [];
	for (const name of names) {
		const id = slugifyTerm(name);
		if (!id || seen.has(id)) continue;
		seen.add(id);
		terms.push({ id, name });
	}
	return terms;
}

/** Strip Markdown syntax down to searchable / excerptable plain text. */
function postBodyToPlainText(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/~~~[\s\S]*?~~~/g, ' ')
		.replace(/`[^`\n]*`/g, ' ')
		.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/^\s{0,3}>\s?/gm, '')
		.replace(/^\s{0,3}#{1,6}\s+/gm, '')
		.replace(/^\s{0,3}[-*+]\s+/gm, '')
		.replace(/^\s{0,3}\d+\.\s+/gm, '')
		.replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
		.replace(/[*_~]{1,3}/g, '')
		.replace(/\|/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Build a short excerpt from the body, cut on a word boundary. */
function derivePostExcerpt(markdown: string): string {
	const text = postBodyToPlainText(markdown);
	if (text.length <= POST_EXCERPT_LENGTH) return text;
	const clipped = text.slice(0, POST_EXCERPT_LENGTH);
	const lastSpace = clipped.lastIndexOf(' ');
	const cut = lastSpace > POST_EXCERPT_LENGTH * 0.6 ? clipped.slice(0, lastSpace) : clipped;
	return `${cut.trimEnd()}…`;
}

/** Estimated reading time in whole minutes (never below 1). */
function computePostReadingTime(markdown: string): number {
	const words = postBodyToPlainText(markdown).split(/\s+/).filter(Boolean).length;
	return Math.max(1, Math.ceil(words / POST_WORDS_PER_MINUTE));
}

/**
 * Coerce a frontmatter date into an ISO-8601 string.
 *
 * Returns an empty string when the value is missing or unparseable — callers
 * treat that as "undated" and sort those posts last rather than crashing.
 */
function normalizePostDate(value: unknown): string {
	if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
	if (typeof value === 'number' && Number.isFinite(value)) {
		const fromNumber = new Date(value);
		return Number.isNaN(fromNumber.getTime()) ? '' : fromNumber.toISOString();
	}
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	if (!trimmed) return '';
	// `2026-01-31 09:00` (space separator) is common in data repos and is not
	// valid ISO-8601 on every engine — normalize before parsing.
	const isoish = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(trimmed) ? trimmed.replace(' ', 'T') : trimmed;
	const parsed = new Date(isoish);
	return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
}

/** A post is hidden when frontmatter marks it as a draft or as not-yet-published. */
function isPostHidden(metadata: Record<string, unknown>): boolean {
	if (metadata.draft === true || metadata.published === false) return true;
	const status = pickPostString(metadata, ['status']);
	if (status && !['published', 'public', 'live'].includes(status.toLowerCase())) return true;
	return false;
}

/** Resolve the directory holding posts, or `null` when the data repo has none. */
async function resolvePostsDir(): Promise<string | null> {
	const contentPath = getContentPath();
	for (const segments of POSTS_DIR_CANDIDATES) {
		const dir = path.join(contentPath, ...segments);
		if (await dirExists(dir)) return dir;
	}
	return null;
}

/**
 * Group the Markdown files in the posts directory by slug.
 * `hello.en.md` and `hello.fr.md` collapse into one slug with two locales.
 */
async function readPostFileIndex(postsDir: string): Promise<Map<string, PostFileRef[]>> {
	const entries = await fsp.readdir(postsDir, { withFileTypes: true });
	const index = new Map<string, PostFileRef[]>();

	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (!/\.mdx?$/i.test(entry.name)) continue;

		const withoutExt = entry.name.replace(/\.mdx?$/i, '');
		const lastDot = withoutExt.lastIndexOf('.');
		const maybeLocale = lastDot > 0 ? withoutExt.slice(lastDot + 1) : '';
		const isLocalized = Boolean(maybeLocale) && POST_LOCALE_SUFFIX.test(maybeLocale);

		const slug = isLocalized ? withoutExt.slice(0, lastDot) : withoutExt;
		if (!slug || slug.startsWith('.')) continue;

		const refs = index.get(slug) ?? [];
		refs.push({ filename: entry.name, locale: isLocalized ? maybeLocale.toLowerCase() : '' });
		index.set(slug, refs);
	}

	return index;
}

/**
 * Pick the best file for a locale: exact match, then the bare language, then
 * English, then the locale-neutral file. Same precedence as
 * `fetchPageContent()`.
 */
function pickPostFileForLocale(refs: readonly PostFileRef[], locale: string): PostFileRef | null {
	if (refs.length === 0) return null;
	const wanted = locale.toLowerCase();
	return (
		refs.find((ref) => ref.locale === wanted) ??
		refs.find((ref) => ref.locale === wanted.split('-')[0]) ??
		refs.find((ref) => ref.locale === 'en') ??
		refs.find((ref) => ref.locale === '') ??
		refs[0]
	);
}

/** Read an author profile from `<postsDir>/authors/<slug>.(md|yml)`, if present. */
async function readPostAuthor(postsDir: string, rawAuthor: string): Promise<PostAuthor> {
	const name = rawAuthor.trim();
	const slug = slugifyTerm(name);
	if (!slug) return { name };

	const authorsDir = path.join(postsDir, POSTS_AUTHORS_DIRNAME);
	if (!(await dirExists(authorsDir))) return { name, slug };

	for (const filename of [`${slug}.md`, `${slug}.yml`, `${slug}.yaml`]) {
		const filepath = path.join(authorsDir, filename);
		if (!(await fsExists(filepath))) continue;
		try {
			const raw = await safeReadFile(filepath, authorsDir);
			const parsed = filename.endsWith('.md') ? parsePostFrontmatter(raw).metadata : yaml.parse(raw);
			const metadata = isRecord(parsed) ? parsed : {};
			return {
				name: pickPostString(metadata, ['name', 'title', 'display_name', 'displayName']) ?? name,
				slug,
				avatar: pickPostString(metadata, ['avatar', 'image', 'photo', 'picture']),
				url: pickPostString(metadata, ['url', 'website', 'link', 'profile'])
			};
		} catch (error) {
			console.warn('[CONTENT] Failed to read post author:', slug, error);
		}
	}

	return { name, slug };
}

/** Normalize one post file into a {@link PostDetail}. */
async function parsePostFile(
	postsDir: string,
	slug: string,
	ref: PostFileRef,
	authorCache: Map<string, Promise<PostAuthor>>
): Promise<PostDetail | null> {
	const filepath = path.join(postsDir, sanitizeFilename(ref.filename));
	const raw = await safeReadFile(filepath, postsDir);
	const { metadata, body } = parsePostFrontmatter(raw);

	if (isPostHidden(metadata)) return null;

	const title = pickPostString(metadata, ['title', 'name', 'heading']) ?? slug.replace(/[-_]+/g, ' ');
	const description =
		pickPostString(metadata, ['description', 'excerpt', 'summary', 'subtitle']) ?? derivePostExcerpt(body);
	const date = normalizePostDate(
		metadata.date ?? metadata.publishedAt ?? metadata.published_at ?? metadata.created_at ?? metadata.createdAt
	);

	const rawAuthor = pickPostString(metadata, ['author', 'authorName', 'author_name', 'by']);
	let author: PostAuthor | undefined;
	if (rawAuthor) {
		let pending = authorCache.get(rawAuthor);
		if (!pending) {
			pending = readPostAuthor(postsDir, rawAuthor);
			authorCache.set(rawAuthor, pending);
		}
		author = await pending;
	}

	const explicitReadingTime = Number(
		metadata.reading_time ?? metadata.readingTime ?? metadata.readingTimeMinutes ?? metadata.read_time
	);

	return {
		slug,
		title,
		description,
		date,
		author,
		categories: pickPostTerms(metadata, ['category', 'categories']),
		tags: pickPostTerms(metadata, ['tag', 'tags']),
		image: pickPostString(metadata, [
			'image',
			'heroImage',
			'hero_image',
			'cover',
			'coverImage',
			'cover_image',
			'thumbnail'
		]),
		readingTimeMinutes:
			Number.isFinite(explicitReadingTime) && explicitReadingTime > 0
				? Math.ceil(explicitReadingTime)
				: computePostReadingTime(body),
		locale: ref.locale || 'en',
		content: body
	};
}

/** Newest first; undated posts sort last, then alphabetically by title. */
function comparePostsByDateDesc(a: PostSummary, b: PostSummary): number {
	const aTime = a.date ? new Date(a.date).getTime() : Number.NaN;
	const bTime = b.date ? new Date(b.date).getTime() : Number.NaN;
	const aValid = Number.isFinite(aTime);
	const bValid = Number.isFinite(bTime);
	if (aValid && bValid && aTime !== bTime) return bTime - aTime;
	if (aValid !== bValid) return aValid ? -1 : 1;
	return a.title.localeCompare(b.title);
}

/**
 * Whether the data repository ships at least one PUBLISHED post.
 *
 * This is the signal the Blog navigation entry is gated on, so it has to agree
 * with what `/blog` will actually render. Two things it must not do:
 *
 * - It must not report "yes" from a directory `resolvePostsDir()` would never
 *   read. Both use the same resolver, so the first existing candidate wins in
 *   both places.
 * - It must not count drafts. A repository whose posts are all `draft: true`
 *   renders an empty listing, and a nav link to an empty page is exactly what
 *   this gate exists to prevent.
 *
 * Only the frontmatter block of each file is parsed, and the scan stops at the
 * first published post, so the common case reads one file.
 */
export async function hasPublishedPosts(locale: string = 'en'): Promise<boolean> {
	const postsDir = await resolvePostsDir();
	if (!postsDir) return false;

	const lang = validateLanguageCode(locale) ? locale : 'en';

	try {
		const index = await readPostFileIndex(postsDir);
		for (const refs of index.values()) {
			// Test the file the LISTING would pick for this locale, not every
			// translation of the slug. Scanning all refs would report "yes" from a
			// published translation while `loadAllPosts()` selects — and hides —
			// the draft for the requested locale, leaving that locale with a Blog
			// link to an empty listing.
			const ref = pickPostFileForLocale(refs, lang);
			if (!ref) continue;
			try {
				const raw = await safeReadFile(path.join(postsDir, sanitizeFilename(ref.filename)), postsDir);
				if (!isPostHidden(parsePostFrontmatter(raw).metadata)) return true;
			} catch {
				// An unreadable file is not evidence of a published post.
			}
		}
	} catch (error) {
		console.error('[CONTENT] Failed to probe for published posts:', error);
	}

	return false;
}

/** Load every published post for a locale, newest first, bodies included. */
async function loadAllPosts(locale: string): Promise<PostDetail[]> {
	const { ensureContentAvailable } = await import('./lib');
	await ensureContentAvailable();

	const postsDir = await resolvePostsDir();
	if (!postsDir) return [];

	const lang = validateLanguageCode(locale) ? locale : 'en';

	try {
		const index = await readPostFileIndex(postsDir);
		const slugs = [...index.keys()];
		const authorCache = new Map<string, Promise<PostAuthor>>();

		const posts = (
			await mapWithConcurrency(slugs, FS_CONCURRENCY, async (slug) => {
				const ref = pickPostFileForLocale(index.get(slug) ?? [], lang);
				if (!ref) return null;
				try {
					return await parsePostFile(postsDir, slug, ref, authorCache);
				} catch (error) {
					console.error('[CONTENT] Failed to load post:', slug, error);
					return null;
				}
			})
		).filter((post): post is PostDetail => post !== null);

		posts.sort(comparePostsByDateDesc);
		return posts;
	} catch (error) {
		console.error('[CONTENT] Failed to load posts:', error);
		return [];
	}
}

/** Drop the Markdown body so listing payloads stay small enough to cache. */
function toPostSummary(post: PostDetail): PostSummary {
	const { content: _content, ...summary } = post;
	return summary;
}

function postMatchesTerm(terms: readonly PostTerm[], raw: string): boolean {
	const wanted = slugifyTerm(raw);
	if (!wanted) return false;
	return terms.some((term) => term.id === wanted || slugifyTerm(term.name) === wanted);
}

function postMatchesQuery(post: PostDetail, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	const haystack = [
		post.title,
		post.description,
		post.author?.name ?? '',
		post.categories.map((term) => term.name).join(' '),
		post.tags.map((term) => term.name).join(' '),
		postBodyToPlainText(post.content)
	]
		.join(' ')
		.toLowerCase();
	return haystack.includes(needle);
}

/**
 * Resolve the effective posts-per-page.
 *
 * Precedence: explicit argument, then `blog.pagination.per_page` (matching the
 * platform's `works.yml` blog schema), then `blog.posts_per_page`, then the
 * built-in default. Always clamped so a bad config value cannot render the
 * whole archive on one page.
 */
async function resolvePostsPerPage(explicit?: number): Promise<number> {
	let configured: number | undefined;
	try {
		const config = (await getCachedConfig()) as Config;
		const raw = config.blog?.pagination?.per_page ?? config.blog?.posts_per_page;
		if (typeof raw === 'number' || typeof raw === 'string') {
			const parsed = Number(raw);
			if (Number.isFinite(parsed)) configured = parsed;
		}
	} catch (error) {
		console.warn('[CONTENT] Failed to read blog pagination config, using default:', error);
	}

	const candidate = explicit ?? configured ?? DEFAULT_POSTS_PER_PAGE;
	if (!Number.isFinite(candidate) || candidate < 1) return DEFAULT_POSTS_PER_PAGE;
	return Math.min(MAX_POSTS_PER_PAGE, Math.floor(candidate));
}

/** The effective posts-per-page for this Work (config-driven, clamped). */
export async function getPostsPerPage(explicit?: number): Promise<number> {
	return resolvePostsPerPage(explicit);
}

/**
 * Fetch blog posts from the data repository, newest first.
 *
 * Filtering (`category`, `tag`, `q`) is applied before pagination so `total`
 * always describes the filtered set — which is what the listing's result count
 * and pagination controls need.
 */
export async function fetchPosts(options: FetchPostsOptions = {}): Promise<FetchPostsResult> {
	const locale = options.lang || 'en';
	const perPage = await resolvePostsPerPage(options.perPage);
	const all = await loadAllPosts(locale);

	let filtered = all;
	const category = options.category;
	const tag = options.tag;
	const query = options.q;

	if (category) {
		filtered = filtered.filter((post) => postMatchesTerm(post.categories, category));
	}
	if (tag) {
		filtered = filtered.filter((post) => postMatchesTerm(post.tags, tag));
	}
	if (query && query.trim()) {
		filtered = filtered.filter((post) => postMatchesQuery(post, query));
	}

	const total = filtered.length;
	const totalPages = Math.max(1, Math.ceil(total / perPage));
	const requestedPage = Number.isFinite(options.page) ? Math.floor(options.page as number) : 1;
	const page = Math.min(Math.max(1, requestedPage || 1), totalPages);
	const start = (page - 1) * perPage;

	return {
		total,
		page,
		perPage,
		totalPages,
		totalUnfiltered: all.length,
		posts: filtered.slice(start, start + perPage).map(toPostSummary)
	};
}

/**
 * Every published post for a locale, newest first, without pagination.
 *
 * `fetchPosts()` re-reads and re-parses the whole posts directory on each
 * call, so walking it page by page to assemble a complete list costs
 * O(posts x pages). Consumers that genuinely need every post — the sitemap,
 * the RSS feed — take this instead and pay for a single pass.
 */
export async function fetchAllPostSummaries(locale: string = 'en'): Promise<PostSummary[]> {
	return (await loadAllPosts(locale)).map(toPostSummary);
}

/**
 * The slug as it arrived, plus its percent-decoded form when that differs.
 *
 * `buildPostHref()` encodes the slug as ONE path segment, because a post
 * filename may legally contain a space, an accent or a `?`. The value that
 * reaches a route is not consistently decoded, though: a page component is
 * handed the RAW segment while `generateMetadata()` is handed the decoded one.
 * Looking the raw segment up against an index keyed by filename therefore
 * missed, and `/blog/caf%C3%A9-notes` answered 404 on the very URL the
 * listing, the feed and the sitemap all advertise.
 *
 * Order matters: the value as given is tried FIRST, so a filename that really
 * does contain a literal `%` still resolves at its own (double-encoded) URL.
 * `decodeURIComponent` throws on a malformed sequence, which is simply a miss.
 * The decoded value is only ever a lookup key — the file that gets read comes
 * from the matched index entry, never from the URL — so it cannot reach the
 * filesystem.
 */
function postSlugCandidates(slug: string): string[] {
	try {
		const decoded = decodeURIComponent(slug);
		if (decoded !== slug) return [slug, decoded];
	} catch {
		// Not a valid percent-encoding; the raw value is all there is to try.
	}
	return [slug];
}

/**
 * Fetch a single post (frontmatter + Markdown body), or `null` when absent.
 *
 * NOTE on the logging below: `slug` arrives from the URL, and Node treats the
 * FIRST argument to `console.*` as a printf-style format string. Interpolating
 * a caller-supplied value there lets a slug containing `%s` swallow the next
 * argument (the error) and generally hands an outsider control of format
 * directives — CodeQL `js/tainted-format-string`. Pass such values as their
 * own arguments, never inside the template literal.
 */
export async function fetchPost(slug: string, locale: string = 'en'): Promise<PostDetail | null> {
	const { ensureContentAvailable } = await import('./lib');
	await ensureContentAvailable();

	const postsDir = await resolvePostsDir();
	if (!postsDir) return null;

	try {
		const sanitizedSlug = sanitizeFilename(slug);
		const lang = validateLanguageCode(locale) ? locale : 'en';
		const index = await readPostFileIndex(postsDir);

		for (const candidate of postSlugCandidates(sanitizedSlug)) {
			const ref = pickPostFileForLocale(index.get(candidate) ?? [], lang);
			// `candidate`, not the URL segment: a post's own `slug` feeds its
			// canonical URL and its JSON-LD, and must be the indexed value.
			if (ref) return await parsePostFile(postsDir, candidate, ref, new Map());
		}

		return null;
	} catch (error) {
		console.error('[CONTENT] Failed to load post:', slug, error);
		return null;
	}
}

/**
 * The posts immediately newer / older than `slug`, for prev-next navigation on
 * the detail page. `previous` is the newer post (the one before it in the
 * newest-first listing).
 */
export async function fetchAdjacentPosts(
	slug: string,
	locale: string = 'en'
): Promise<{ previous: PostSummary | null; next: PostSummary | null }> {
	const posts = await loadAllPosts(locale);
	// Same raw-vs-decoded segment problem as `fetchPost()`: without this the
	// prev / next links silently vanish on a post with an encoded slug.
	let index = -1;
	for (const candidate of postSlugCandidates(slug)) {
		index = posts.findIndex((post) => post.slug === candidate);
		if (index !== -1) break;
	}
	if (index === -1) return { previous: null, next: null };
	return {
		previous: index > 0 ? toPostSummary(posts[index - 1]) : null,
		next: index < posts.length - 1 ? toPostSummary(posts[index + 1]) : null
	};
}

/** Read optional `categories` / `tags` declaration files that sit next to the posts. */
async function readDeclaredPostTerms(postsDir: string, kind: 'categories' | 'tags'): Promise<PostTerm[]> {
	for (const filename of [`${kind}.yml`, `${kind}.yaml`, `${kind}.json`]) {
		const filepath = path.join(postsDir, filename);
		if (!(await fsExists(filepath))) continue;
		try {
			const raw = await safeReadFile(filepath, postsDir);
			const parsed = filename.endsWith('.json') ? JSON.parse(raw) : yaml.parse(raw);
			const list = Array.isArray(parsed)
				? parsed
				: isRecord(parsed) && Array.isArray(parsed[kind])
					? (parsed[kind] as unknown[])
					: [];
			const terms: PostTerm[] = [];
			for (const entry of list) {
				if (typeof entry === 'string' && entry.trim()) {
					terms.push({ id: slugifyTerm(entry), name: entry.trim() });
				} else if (isRecord(entry)) {
					const name =
						typeof entry.name === 'string' ? entry.name : typeof entry.id === 'string' ? entry.id : '';
					const id =
						typeof entry.id === 'string' && entry.id.trim() ? slugifyTerm(entry.id) : slugifyTerm(name);
					if (id && name.trim()) terms.push({ id, name: name.trim() });
				}
			}
			return terms.filter((term) => Boolean(term.id));
		} catch (error) {
			console.warn('[CONTENT] Failed to read blog taxonomy file:', kind, filename, error);
		}
	}
	return [];
}

/**
 * Categories and tags for the blog.
 *
 * Terms are derived from post frontmatter and, when the data repo declares
 * `categories.yml` / `tags.yml` beside the posts, those declarations supply the
 * canonical display name and ordering. Declared-but-unused terms are returned
 * with `count: 0` so their pages resolve (with an empty state) instead of
 * 404-ing.
 */
export async function fetchPostTaxonomies(locale: string = 'en'): Promise<PostTaxonomies> {
	const postsDir = await resolvePostsDir();
	if (!postsDir) return { categories: [], tags: [] };

	const [posts, declaredCategories, declaredTags] = await Promise.all([
		loadAllPosts(locale),
		readDeclaredPostTerms(postsDir, 'categories'),
		readDeclaredPostTerms(postsDir, 'tags')
	]);

	const build = (declared: PostTerm[], pick: (post: PostDetail) => PostTerm[]): PostTermWithCount[] => {
		const byId = new Map<string, PostTermWithCount>();
		const declaredIds = new Set<string>();
		// Two declarations can slugify to the same id ("Product Updates" and
		// "product-updates"). Keep the first and drop the rest, or the listing
		// grows duplicate chips that all point at the same archive.
		const declaredOrder: PostTerm[] = [];
		for (const term of declared) {
			if (declaredIds.has(term.id)) continue;
			byId.set(term.id, { ...term, count: 0 });
			declaredIds.add(term.id);
			declaredOrder.push(term);
		}
		for (const post of posts) {
			for (const term of pick(post)) {
				const existing = byId.get(term.id);
				if (existing) {
					existing.count += 1;
				} else {
					byId.set(term.id, { ...term, count: 1 });
				}
			}
		}

		// A `categories.yml` / `tags.yml` in the data repository is an editorial
		// decision, and its ORDER is part of that decision — sorting declared
		// terms by post count would throw it away. Declared terms therefore keep
		// their file order; terms that only appear in frontmatter are appended
		// after them, most-used first.
		const declaredTerms: PostTermWithCount[] = [];
		for (const term of declaredOrder) {
			const entry = byId.get(term.id);
			if (entry) declaredTerms.push(entry);
		}
		const derivedTerms = [...byId.values()]
			.filter((term) => !declaredIds.has(term.id))
			.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

		return [...declaredTerms, ...derivedTerms];
	};

	return {
		categories: build(declaredCategories, (post) => post.categories),
		tags: build(declaredTags, (post) => post.tags)
	};
}

/**
 * Cached version of {@link fetchPosts}.
 *
 * Keyed by locale, the active filters AND the content revision. The revision
 * pin matters because a data-repository sync only clears the tag-based caches
 * when `invalidateContentCaches()` actually runs in a non-render phase; a
 * cold-started instance that missed that call would otherwise keep serving a
 * pre-sync post list until the TTL expired. Same reasoning as
 * {@link getCachedItems}.
 */
export const getCachedPosts = async (options: FetchPostsOptions = {}) => {
	const locale = options.lang || 'en';
	const revision = await getContentRevision();
	const optionsKey = JSON.stringify({
		page: options.page ?? 1,
		perPage: options.perPage ?? null,
		category: options.category ?? '',
		tag: options.tag ?? '',
		q: options.q ?? ''
	});

	return unstable_cache(async (_revision: string, _optionsKey: string) => fetchPosts(options), ['posts', locale], {
		revalidate: CONTENT_CACHE_TTL.LISTING,
		tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.POSTS, CACHE_TAGS.POSTS_LOCALE(locale)]
	})(revision, optionsKey);
};

/** Cached version of {@link fetchAllPostSummaries}, pinned to the content revision. */
export const getCachedAllPostSummaries = async (locale: string = 'en') => {
	const revision = await getContentRevision();
	return unstable_cache(async (_revision: string) => fetchAllPostSummaries(locale), ['posts-all', locale], {
		revalidate: CONTENT_CACHE_TTL.LISTING,
		tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.POSTS, CACHE_TAGS.POSTS_LOCALE(locale)]
	})(revision);
};

/** Cached version of {@link fetchPost}, pinned to the content revision. */
export const getCachedPost = async (slug: string, locale: string = 'en') => {
	const revision = await getContentRevision();
	return unstable_cache(async (_revision: string) => fetchPost(slug, locale), ['post', slug, locale], {
		revalidate: CONTENT_CACHE_TTL.ITEM,
		tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.POSTS, CACHE_TAGS.POST(slug)]
	})(revision);
};

/** Cached version of {@link fetchAdjacentPosts}, pinned to the content revision. */
export const getCachedAdjacentPosts = async (slug: string, locale: string = 'en') => {
	const revision = await getContentRevision();
	return unstable_cache(
		async (_revision: string) => fetchAdjacentPosts(slug, locale),
		['post-adjacent', slug, locale],
		{
			revalidate: CONTENT_CACHE_TTL.ITEM,
			tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.POSTS, CACHE_TAGS.POST(slug)]
		}
	)(revision);
};

/** Cached version of {@link fetchPostTaxonomies}, pinned to the content revision. */
export const getCachedPostTaxonomies = async (locale: string = 'en') => {
	const revision = await getContentRevision();
	return unstable_cache(async (_revision: string) => fetchPostTaxonomies(locale), ['post-taxonomies', locale], {
		revalidate: CONTENT_CACHE_TTL.CONTENT,
		tags: [CACHE_TAGS.CONTENT, CACHE_TAGS.POSTS, CACHE_TAGS.POSTS_LOCALE(locale)]
	})(revision);
};

import { PaymentPlan } from '../constants/payment';

/**
 * Which plan a Stripe price or a Polar product stands for (spec 065), read from server
 * configuration. The plan checkouts used to take the price and the plan from the request body,
 * so a cheap price could be bought with `planId: 'premium'`, and a Polar plan checkout could carry
 * sponsor-ad metadata. The catalog is built from the same sources the pricing page picks its ids
 * from (`hooks/use-pricing-section.ts`, `hooks/use-create-checkout.ts`): the per-currency monthly
 * and yearly ids of the billing configs, then each plan card (`works.yml` `pricing.plans` and the
 * built-in defaults). Sponsor-ad ids are kept apart: they are never a plan.
 *
 * Kept free of app imports with side effects so it can be unit-tested;
 * `plan-checkout-catalog.ts` feeds it the live configuration.
 */

export type PlanPriceTarget = { kind: 'plan'; planId: string } | { kind: 'sponsor_ad' };

export interface PlanPriceSources {
	plans: ReadonlyArray<{ planId: string; ids: ReadonlyArray<unknown> }>;
	sponsorAds: ReadonlyArray<unknown>;
}

export interface PlanPriceCatalog {
	readonly targets: ReadonlyMap<string, PlanPriceTarget>;
	/** Ids configured for two different targets. They grant nothing until the configuration is fixed. */
	readonly ambiguous: ReadonlySet<string>;
}

/** The plans the pricing page can check out. */
const CHECKOUT_PLAN_IDS: ReadonlySet<string> = new Set(Object.values(PaymentPlan));
/** The currencies the billing configs carry ids for. */
const BILLING_CURRENCIES = ['usd', 'eur', 'gbp', 'cad'] as const;

/** A billing config entry (`lib/config/billing/types.ts` `PlanConfig`), read loosely. */
export interface BillingPlanEntry {
	productId?: string;
	usd?: { amount?: { monthly?: string; yearly?: string } };
	eur?: { amount?: { monthly?: string; yearly?: string } };
	gbp?: { amount?: { monthly?: string; yearly?: string } };
	cad?: { amount?: { monthly?: string; yearly?: string } };
}

/** The plan card fields the checkouts read (`lib/content.ts` `PricingConfig`). */
export interface PlanCard {
	id?: unknown;
	name?: unknown;
	stripePriceId?: unknown;
	annualPriceId?: unknown;
	polarProductId?: unknown;
	trialPeriodDays?: unknown;
	trialAmountId?: unknown;
	/** The site charges this plan's trial amount (`NEXT_PUBLIC_AUTHORIZED_TRIAL_AMOUNT` for the defaults). */
	isAuthorizedTrialAmount?: unknown;
}

export function normalizeCatalogId(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	return value.trim() || undefined;
}

function sameTarget(a: PlanPriceTarget, b: PlanPriceTarget): boolean {
	if (a.kind === 'plan' && b.kind === 'plan') {
		return a.planId === b.planId;
	}
	return a.kind === b.kind;
}

export function buildPlanPriceCatalog(sources: PlanPriceSources): PlanPriceCatalog {
	const targets = new Map<string, PlanPriceTarget>();
	const ambiguous = new Set<string>();

	const add = (value: unknown, target: PlanPriceTarget) => {
		const id = normalizeCatalogId(value);
		if (!id || ambiguous.has(id)) {
			return;
		}
		const existing = targets.get(id);
		if (!existing) {
			targets.set(id, target);
			return;
		}
		if (!sameTarget(existing, target)) {
			targets.delete(id);
			ambiguous.add(id);
		}
	};

	for (const plan of sources.plans) {
		for (const id of plan.ids) {
			add(id, { kind: 'plan', planId: plan.planId });
		}
	}
	for (const id of sources.sponsorAds) {
		add(id, { kind: 'sponsor_ad' });
	}
	return { targets, ambiguous };
}

/** The plan a configured price or product grants; `undefined` for an unknown, sponsor-ad or ambiguous id. */
export function planOfCatalogId(catalog: PlanPriceCatalog, value: unknown): string | undefined {
	const id = normalizeCatalogId(value);
	if (!id) {
		return undefined;
	}
	const target = catalog.targets.get(id);
	if (target?.kind !== 'plan') {
		return undefined;
	}
	return target.planId;
}

export function isSponsorAdCatalogId(catalog: PlanPriceCatalog, value: unknown): boolean {
	const id = normalizeCatalogId(value);
	if (!id) {
		return false;
	}
	return catalog.targets.get(id)?.kind === 'sponsor_ad';
}

/** A plan id the pricing page can check out, from a product's `metadata.plan` or a card's `id`. */
export function toCheckoutPlanId(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const planId = value.trim().toLowerCase();
	if (!CHECKOUT_PLAN_IDS.has(planId)) {
		return undefined;
	}
	return planId;
}

function billingIds(entry: BillingPlanEntry | undefined, withProduct: boolean): unknown[] {
	if (!entry) {
		return [];
	}
	const ids: unknown[] = [];
	if (withProduct) {
		ids.push(entry.productId);
	}
	for (const currency of BILLING_CURRENCIES) {
		const amount = entry[currency]?.amount;
		ids.push(amount?.monthly, amount?.yearly);
	}
	return ids;
}

export interface PlanCatalogConfig {
	/** `STRIPE_CONFIG` or `POLAR_CONFIG`, keyed by plan id. */
	billing: Partial<Record<string, BillingPlanEntry>>;
	/** The plan cards: `works.yml` `pricing.plans` and the built-in defaults. */
	cards: ReadonlyArray<PlanCard>;
	/** The sponsor-ad price (Stripe) or product (Polar) ids of the sponsor checkout. */
	sponsorAds: ReadonlyArray<unknown>;
}

/** Stripe price ids per plan: the billing config's monthly and yearly prices, and each card's prices. */
export function collectStripePlanPriceSources(config: PlanCatalogConfig): PlanPriceSources {
	const plans: Array<{ planId: string; ids: unknown[] }> = [];
	for (const [planId, entry] of Object.entries(config.billing)) {
		if (CHECKOUT_PLAN_IDS.has(planId)) {
			plans.push({ planId, ids: billingIds(entry, false) });
		}
	}
	for (const card of config.cards) {
		const planId = toCheckoutPlanId(card.id);
		if (planId) {
			plans.push({ planId, ids: [card.stripePriceId, card.annualPriceId] });
		}
	}
	return { plans, sponsorAds: config.sponsorAds };
}

/** Polar product ids per plan: the billing config's product and per-currency ids, and each card's product. */
export function collectPolarPlanProductSources(config: PlanCatalogConfig): PlanPriceSources {
	const plans: Array<{ planId: string; ids: unknown[] }> = [];
	for (const [planId, entry] of Object.entries(config.billing)) {
		if (CHECKOUT_PLAN_IDS.has(planId)) {
			plans.push({ planId, ids: billingIds(entry, true) });
		}
	}
	for (const card of config.cards) {
		const planId = toCheckoutPlanId(card.id);
		if (planId) {
			plans.push({ planId, ids: [card.polarProductId] });
		}
	}
	return { plans, sponsorAds: config.sponsorAds };
}

/** The first card for a plan: `works.yml` cards are listed before the built-in defaults. */
export function findPlanCard(cards: ReadonlyArray<PlanCard>, planId: string): PlanCard | undefined {
	return cards.find((card) => toCheckoutPlanId(card.id) === planId);
}

/** The name to show for a plan: its card's name, or the plan id. */
export function planCardName(card: PlanCard | undefined, planId: string): string {
	if (typeof card?.name === 'string' && card.name.trim()) {
		return card.name.trim();
	}
	return planId;
}

export interface StripeTrial {
	days: number;
	/** The trial-amount price charged at the start, when the plan configures one. */
	amountPriceId?: string;
}

export interface StripeTrialRequest {
	/** The buyer asked for the plan's trial. */
	requested: boolean;
	/** The checkout charges a trial amount (the hosted checkout does, the embedded form does not). */
	withAmount: boolean;
}

/**
 * The trial a checkout may grant: the plan card's length and trial-amount price, never the
 * request's. A trialing subscription counts as active, so a buyer-chosen length was up to two
 * years of the plan for free.
 */
export function resolveStripeTrial(card: PlanCard | undefined, request: StripeTrialRequest): StripeTrial | null {
	if (!request.requested || !card) {
		return null;
	}
	const days = typeof card.trialPeriodDays === 'number' ? Math.floor(card.trialPeriodDays) : 0;
	if (days <= 0) {
		return null;
	}
	if (!request.withAmount) {
		return { days };
	}
	const amountPriceId = normalizeCatalogId(card.trialAmountId);
	const amountAuthorized = card.isAuthorizedTrialAmount === true;
	if (!amountAuthorized || !amountPriceId) {
		return null;
	}
	return { days, amountPriceId };
}

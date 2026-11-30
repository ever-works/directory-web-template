import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2971. On /client/sponsorships, Renew in the sponsorship detail modal sent the browser to
 * `/sponsor` (the new-sponsor form, and not even a locale-aware path) instead of renewing the ad:
 * the expired ad was never renewed and the owner had to submit a new ad that went through admin
 * review again. The modal also offered Renew for expired ads only, while the list (and the renew
 * route) also renew an active ad that stores no subscription (approved without payment).
 *
 * The modal now hands the ad to an `onRenew` callback, which the page wires to the same
 * RenewDialog the list uses (`POST /api/sponsor-ads/user/{id}/renew`, then checkout), and shows
 * Renew only when `canStartSponsorAdRenewal` allows it and a callback is given.
 *
 * These tests render the real `SponsorshipDetailModal` with `useSponsorAdDetail`, `next-intl`,
 * `@heroui/react`, `sonner` and the API client replaced. The `Button` stub records each button's
 * label and `onPress`, so a test can press one after the render. The module graph is CommonJS
 * under `tsx --test`, so intercepting `Module._load` is enough.
 */
type Ad = {
	id: string;
	userId: string;
	status: string;
	interval: string;
	itemSlug: string;
	amount: number;
	currency: string;
	paymentProvider: string;
	subscriptionId: string | null;
	customerId: string | null;
	startDate: Date | null;
	endDate: Date | null;
	createdAt: Date;
	reviewedAt: Date | null;
	rejectionReason: string | null;
	cancelReason: string | null;
};

type Pressable = { label: string; onPress?: () => unknown };

const state = {
	/** The ad `useSponsorAdDetail` answers with. */
	ad: null as Ad | null,
	/** Every button rendered in the last render, in order. */
	buttons: [] as Pressable[],
	/** Every `window.location.href` assignment made while a button was pressed. */
	navigations: [] as string[]
};

const noop = () => undefined;

type StubButtonProps = { children?: ReactNode; onPress?: () => unknown; isDisabled?: boolean };

const stubs: Record<string, unknown> = {
	'next-intl': { useTranslations: () => (key: string) => key },
	'@heroui/react': {
		Button: ({ children, onPress, isDisabled }: StubButtonProps) => {
			state.buttons.push({ label: String(children), onPress });
			return createElement('button', { type: 'button', disabled: isDisabled }, children);
		}
	},
	sonner: { toast: { success: noop, error: noop } },
	'@/hooks/use-sponsor-ad-detail': {
		useSponsorAdDetail: (id: string | null) => ({
			data: id && state.ad?.id === id ? state.ad : undefined,
			isLoading: false,
			error: null,
			refetch: noop
		})
	},
	'@/lib/api/server-api-client': {
		serverClient: {
			post: async () => {
				throw new Error('the detail modal must not call the API in this spec');
			}
		},
		apiUtils: { isSuccess: () => false, getErrorMessage: () => 'unexpected' }
	}
};

const loader = Module as unknown as {
	_load: (request: string, parent?: { filename?: string }, ...rest: unknown[]) => unknown;
};
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, parent?: { filename?: string }, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, parent, ...rest);
};
const { SponsorshipDetailModal } = require('../../../components/sponsorships/sponsorship-detail-modal') as {
	SponsorshipDetailModal: (props: Record<string, unknown>) => ReactNode;
};
loader._load = originalLoad;

function ad(id: string, status: string, subscriptionId: string | null): Ad {
	return {
		id,
		userId: 'user-owner',
		status,
		interval: 'weekly',
		itemSlug: `item-${id}`,
		amount: 1000,
		currency: 'usd',
		paymentProvider: 'stripe',
		subscriptionId,
		customerId: subscriptionId ? 'cus_test_owner' : null,
		startDate: new Date('2026-11-20T00:00:00Z'),
		endDate: new Date('2026-11-27T00:00:00Z'),
		createdAt: new Date('2026-11-19T00:00:00Z'),
		reviewedAt: null,
		rejectionReason: null,
		cancelReason: null
	};
}

/** Renders the open modal for `sponsorAd` and returns the labels of the buttons it shows. */
function open(sponsorAd: Ad, onRenew?: (renewed: unknown) => void) {
	state.ad = sponsorAd;
	state.buttons = [];
	renderToStaticMarkup(
		createElement(SponsorshipDetailModal as never, {
			isOpen: true,
			sponsorshipId: sponsorAd.id,
			onClose: noop,
			onActionComplete: noop,
			...(onRenew ? { onRenew } : {})
		})
	);
	return state.buttons.map((button) => button.label);
}

/** Presses a rendered button, recording any `window.location.href` it assigns. */
async function press(label: string) {
	const button = state.buttons.find((candidate) => candidate.label === label);
	assert.ok(button, `no ${label} button: ${state.buttons.map((b) => b.label).join(', ')}`);
	const location = {
		get href() {
			return 'http://localhost:3000/en/client/sponsorships';
		},
		set href(value: string) {
			state.navigations.push(value);
		}
	};
	const scope = globalThis as unknown as { window?: unknown };
	const previous = scope.window;
	scope.window = { location };
	try {
		await button.onPress?.();
	} finally {
		scope.window = previous;
	}
}

beforeEach(() => {
	state.ad = null;
	state.buttons = [];
	state.navigations.length = 0;
});

describe('SponsorshipDetailModal Renew renews the ad (T-2971)', () => {
	it('an expired ad: Renew hands the ad to onRenew and navigates nowhere', async () => {
		const expired = ad('ad-expired', 'expired', 'sub_first');
		const renewed: unknown[] = [];

		const labels = open(expired, (value) => renewed.push(value));
		assert.ok(labels.includes('RENEW_SPONSORSHIP'), labels.join(', '));

		await press('RENEW_SPONSORSHIP');

		assert.deepEqual(state.navigations, [], 'Renew navigated away');
		assert.equal(renewed.length, 1, 'onRenew was not called once');
		assert.equal(renewed[0], expired, 'onRenew did not receive the ad shown in the modal');
	});

	it('an active ad that stores no subscription (approved without payment): Renew and Cancel, Renew hands over the ad', async () => {
		for (const subscriptionId of [null, '', '   ']) {
			state.navigations.length = 0;
			const unpaid = ad('ad-active-unpaid', 'active', subscriptionId);
			const renewed: unknown[] = [];

			const labels = open(unpaid, (value) => renewed.push(value));
			assert.ok(labels.includes('RENEW_SPONSORSHIP'), `${JSON.stringify(subscriptionId)}: ${labels.join(', ')}`);
			assert.ok(labels.includes('CANCEL_SPONSORSHIP'), `${JSON.stringify(subscriptionId)}: ${labels.join(', ')}`);

			await press('RENEW_SPONSORSHIP');

			assert.deepEqual(state.navigations, [], JSON.stringify(subscriptionId));
			assert.deepEqual(renewed, [unpaid], JSON.stringify(subscriptionId));
		}
	});

	it('an active ad that stores a subscription has Cancel but no Renew (it already renews through it)', () => {
		const labels = open(ad('ad-active-subscribed', 'active', 'sub_first'), noop);
		assert.ok(labels.includes('CANCEL_SPONSORSHIP'), labels.join(', '));
		assert.ok(!labels.includes('RENEW_SPONSORSHIP'), `Renew is offered: ${labels.join(', ')}`);
	});

	it('a pending, cancelled or rejected ad has no Renew', () => {
		for (const status of ['pending_payment', 'pending', 'cancelled', 'rejected']) {
			const labels = open(ad(`ad-${status}`, status, null), noop);
			assert.ok(!labels.includes('RENEW_SPONSORSHIP'), `${status}: ${labels.join(', ')}`);
		}
	});

	it('without an onRenew callback there is no Renew, and an expired ad still gets a Close button', () => {
		const labels = open(ad('ad-expired', 'expired', 'sub_first'));
		assert.ok(!labels.includes('RENEW_SPONSORSHIP'), `Renew is offered: ${labels.join(', ')}`);
		assert.ok(labels.includes('CLOSE'), labels.join(', '));
	});
});

describe('the modal asks the shared rule, and the page wires it to the RenewDialog (T-2971)', () => {
	const source = (relative: string) => readFileSync(join(__dirname, relative), 'utf8').replace(/\s+/g, ' ');

	it('the modal asks canStartSponsorAdRenewal and never sends the browser to /sponsor', () => {
		const modal = source('../../../components/sponsorships/sponsorship-detail-modal.tsx');
		assert.ok(modal.includes('canStartSponsorAdRenewal(sponsorAd)'), 'the modal does not ask the shared rule');
		assert.ok(!/['"`]\/sponsor['"`]/.test(modal), 'the modal still names the /sponsor path');
	});

	it('the sponsorships page passes onRenew to the modal, closing it and opening the RenewDialog', () => {
		const page = source('../../../app/[locale]/client/sponsorships/sponsorships-content.tsx');
		const modalElement = page.match(/<SponsorshipDetailModal [^>]*\/>/)?.[0] ?? '';
		const handler = modalElement.match(/onRenew=\{(\w+)\}/)?.[1];
		assert.ok(handler, `the modal is given no onRenew: ${modalElement}`);
		const body =
			page.match(new RegExp(`const ${handler} = useCallback\\(([\\s\\S]*?)\\[[^\\]]*\\]\\s*\\);`))?.[1] ?? '';
		assert.ok(body.includes('handleCloseModal()'), `${handler} does not close the modal: ${body}`);
		assert.ok(body.includes('handleRenewClick(sponsorAd)'), `${handler} does not open the RenewDialog: ${body}`);
	});
});

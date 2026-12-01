import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2993. On /client/sponsorships, the sponsorship detail modal reads the ad from its own query,
 * `['sponsor-ad-detail', id]`, which stays fresh for 2 minutes. After a cancel (from the modal or
 * from the list), `useUserSponsorAds` invalidated only `['user-sponsor-ads']`, so reopening the
 * ad's details within 2 minutes still showed Active and offered Cancel (and Renew where the ad
 * qualifies); pressing Cancel again then failed with a 400 from the cancel route. Invalidating
 * the keys was not enough either: `serverClient` keeps its own five-minute cache of GET responses
 * in front of React Query, so the refetch got the old list and the old detail back.
 *
 * Every place the hook refreshes the user's sponsor ads after a change (`refreshData`, which the
 * page runs after the modal's cancel, and the create and cancel mutations' `onSuccess`) now clears
 * that client cache, then invalidates the list and resets every cached detail,
 * `['sponsor-ad-detail']`. A reset, not an invalidation: an invalidated detail keeps its old data,
 * so a modal reopened before the refetch returns would still show the old status and offer Cancel.
 *
 * These tests render a component that calls the real `useUserSponsorAds`, with
 * `@tanstack/react-query`, `sonner` and the API client replaced. The `useMutation` stub runs the
 * mutation's own `mutationFn` and then its `onSuccess`, as React Query does; the `useQueryClient`
 * stub records every `invalidateQueries` and `resetQueries` key and the API client stub every
 * `clearCache` call, in one ordered list. The module graph is CommonJS under `tsx --test`, so intercepting
 * `Module._load` is enough.
 */
type QueryKey = readonly unknown[];
type MutationOptions = {
	mutationFn: (variables: unknown) => Promise<unknown>;
	onSuccess?: (data: unknown, variables: unknown, context: unknown) => unknown;
	onError?: (error: Error, variables: unknown, context: unknown) => unknown;
};
type Hook = {
	refreshData: () => void;
	cancelSponsorAd: (id: string, cancelReason?: string) => Promise<boolean>;
	createSponsorAd: (input: Record<string, unknown>) => Promise<unknown>;
};

const CLEAR_CACHE = 'serverClient.clearCache()';

const state = {
	/** Every `serverClient.clearCache()` call, `invalidateQueries` key and `resetQueries` key (`{ reset }`). */
	refreshes: [] as (QueryKey | { reset: QueryKey } | typeof CLEAR_CACHE)[],
	/** Every URL the API client posted to, in order. */
	posts: [] as string[],
	/** What the last render of the harness got back from `useUserSponsorAds`. */
	hook: null as Hook | null
};

const noop = () => undefined;

const stubs: Record<string, unknown> = {
	'@tanstack/react-query': {
		useQuery: () => ({ data: undefined, isLoading: false, isFetching: false, error: null, refetch: noop }),
		useQueryClient: () => ({
			invalidateQueries: async (filters: { queryKey: QueryKey }) => {
				state.refreshes.push(filters.queryKey);
			},
			resetQueries: async (filters: { queryKey: QueryKey }) => {
				state.refreshes.push({ reset: filters.queryKey });
			}
		}),
		useMutation: (options: MutationOptions) => ({
			isPending: false,
			mutateAsync: async (variables: unknown) => {
				try {
					const data = await options.mutationFn(variables);
					await options.onSuccess?.(data, variables, undefined);
					return data;
				} catch (error) {
					await options.onError?.(error as Error, variables, undefined);
					throw error;
				}
			}
		})
	},
	sonner: { toast: { success: noop, error: noop } },
	'@/lib/api/server-api-client': {
		serverClient: {
			get: async () => {
				throw new Error('the hook must not GET in this spec');
			},
			post: async (url: string) => {
				state.posts.push(url);
				return { data: { success: true, data: { id: 'ad-created' }, message: 'ok' } };
			},
			clearCache: () => {
				state.refreshes.push(CLEAR_CACHE);
			}
		},
		apiUtils: { isSuccess: () => true, getErrorMessage: () => 'unexpected' }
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
const { useUserSponsorAds } = require('../../../hooks/use-user-sponsor-ads') as {
	useUserSponsorAds: () => Hook;
};
loader._load = originalLoad;

/** Renders a component that calls `useUserSponsorAds` and returns what the hook gave it. */
function renderHook(): Hook {
	function Harness(): ReactNode {
		state.hook = useUserSponsorAds();
		return null;
	}
	renderToStaticMarkup(createElement(Harness));
	assert.ok(state.hook, 'the harness did not render the hook');
	return state.hook;
}

/**
 * What every refresh after a change must do: drop the client's cached GETs, invalidate the list, then
 * reset every cached detail (so a reopened modal waits for the current ad instead of showing the old one).
 */
const REFRESH = [CLEAR_CACHE, ['user-sponsor-ads'], { reset: ['sponsor-ad-detail'] }];

beforeEach(() => {
	state.refreshes = [];
	state.posts = [];
	state.hook = null;
});

describe('useUserSponsorAds refreshes the cached sponsorship details after a change (T-2993)', () => {
	it('refreshData (run by the page after the modal cancels) clears the client cache, then invalidates the list and resets every cached detail', () => {
		const hook = renderHook();

		hook.refreshData();

		assert.deepEqual(state.refreshes, REFRESH, JSON.stringify(state.refreshes));
	});

	it("the cancel mutation's onSuccess (the list's cancel) clears the client cache, then invalidates the list and resets every cached detail", async () => {
		const hook = renderHook();

		const cancelled = await hook.cancelSponsorAd('ad-active', 'no longer needed');

		assert.equal(cancelled, true, 'the cancel did not succeed');
		assert.deepEqual(state.posts, ['/api/sponsor-ads/user/ad-active/cancel'], 'the cancel route was not called');
		assert.deepEqual(state.refreshes, REFRESH, JSON.stringify(state.refreshes));
	});

	it("the create mutation's onSuccess clears the client cache, then invalidates the list and resets every cached detail", async () => {
		const hook = renderHook();

		await hook.createSponsorAd({ itemSlug: 'item-a', itemName: 'Item A', interval: 'weekly' });

		assert.deepEqual(state.posts, ['/api/sponsor-ads/user'], 'the create route was not called');
		assert.deepEqual(state.refreshes, REFRESH, JSON.stringify(state.refreshes));
	});
});

'use client';

import { useQuery } from '@tanstack/react-query';
import { useLocale } from 'next-intl';
import { serverClient, apiUtils } from '@/lib/api/server-api-client';
import type { RelationTargetOption } from '@/lib/item-relations-edit';

const fetchRelationTargetOptions = async (locale: string): Promise<RelationTargetOption[]> => {
	const query = apiUtils.createQueryString({ lang: locale });
	const response = await serverClient.get<{ items: RelationTargetOption[] }>(`/api/items/relation-targets?${query}`);

	if (!apiUtils.isSuccess(response)) {
		throw new Error(apiUtils.getErrorMessage(response));
	}

	return response.data.items;
};

/** The published items the admin editor's relation picker offers (spec 072), in the page's language. */
export function useRelationTargetOptions(enabled = true) {
	const locale = useLocale();
	return useQuery({
		queryKey: ['relation-target-options', locale],
		queryFn: () => fetchRelationTargetOptions(locale),
		enabled,
		staleTime: 5 * 60 * 1000,
		gcTime: 10 * 60 * 1000
	});
}

import { Skeleton } from '@/components/ui/skeleton';
import { useTranslations } from 'next-intl';

export default function LoadingItemPreview() {
	const t = useTranslations('common');
	return (
		<div role="status" aria-busy="true" className="flex flex-col gap-4 p-6 text-sm text-default-600">
			<span>{t('LOADING')}</span>
			<Skeleton className="h-8 w-1/2 rounded-lg bg-default-200 motion-reduce:animate-none motion-reduce:before:animate-none" />
			<Skeleton className="h-24 rounded-lg bg-default-100 motion-reduce:animate-none motion-reduce:before:animate-none" />
		</div>
	);
}

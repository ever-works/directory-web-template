import { useTranslations } from 'next-intl';

export default function LoadingItemPreview() {
	const t = useTranslations('common');
	return (
		<div role="status" aria-busy="true" className="space-y-4 p-6 text-sm text-default-600">
			<span>{t('LOADING')}</span>
			<div className="h-8 w-1/2 rounded-lg bg-default-200 motion-safe:animate-pulse" />
			<div className="h-24 rounded-lg bg-default-100 motion-safe:animate-pulse" />
		</div>
	);
}

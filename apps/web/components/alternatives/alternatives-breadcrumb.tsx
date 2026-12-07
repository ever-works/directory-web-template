import { Link } from '@/i18n/navigation';

const CRUMB_LINK_CLASS = 'hover:text-gray-900 dark:hover:text-white transition-colors duration-200';

/** Home / Alternatives / current page. Without `currentLabel`, the alternatives index is the current page. */
export function AlternativesBreadcrumb({
	homeLabel,
	indexLabel,
	currentLabel
}: {
	homeLabel: string;
	indexLabel: string;
	currentLabel?: string;
}) {
	return (
		<nav aria-label="Breadcrumb" className="mb-6 text-sm text-gray-500 dark:text-gray-400">
			<ol className="flex flex-wrap items-center gap-2">
				<li>
					<Link href="/" className={CRUMB_LINK_CLASS}>
						{homeLabel}
					</Link>
				</li>
				<li aria-hidden="true">/</li>
				{currentLabel && (
					<>
						<li>
							<Link href="/alternatives" className={CRUMB_LINK_CLASS}>
								{indexLabel}
							</Link>
						</li>
						<li aria-hidden="true">/</li>
						<li aria-current="page" className="text-gray-900 dark:text-white">
							{currentLabel}
						</li>
					</>
				)}
				{!currentLabel && (
					<li aria-current="page" className="text-gray-900 dark:text-white">
						{indexLabel}
					</li>
				)}
			</ol>
		</nav>
	);
}

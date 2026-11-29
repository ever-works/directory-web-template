'use client';

import { useTranslations } from 'next-intl';
import { FiCheck, FiClock, FiCreditCard } from 'react-icons/fi';
import { IconType } from 'react-icons';
import { Link } from '@/i18n/navigation';
import { cn } from '@/lib/utils';
import {
	SubmissionPaymentStatus,
	getSubmissionCheckoutPath,
	type SubmissionPayment
} from '@/lib/submit/submission-payment';

/**
 * Spec 064: where a submission made with a paid plan stands with its payment. The submitter gets
 * a "Pay Now" link while payment is due; an admin sees the same states without the link.
 */

interface PaymentLabelConfig {
	labelKey: string;
	icon: IconType;
	tone: string;
}

const PAYMENT_LABELS: Record<Exclude<SubmissionPaymentStatus, 'none'>, PaymentLabelConfig> = {
	due: {
		labelKey: 'PAYMENT_DUE',
		icon: FiCreditCard,
		tone: 'text-amber-700 dark:text-amber-300'
	},
	after_approval: {
		labelKey: 'PAYMENT_AFTER_APPROVAL',
		icon: FiClock,
		tone: 'text-gray-500 dark:text-gray-400'
	},
	paid: {
		labelKey: 'PAYMENT_PAID',
		icon: FiCheck,
		tone: 'text-emerald-700 dark:text-emerald-300'
	}
};

function hasPaymentState(payment: SubmissionPayment | undefined): payment is SubmissionPayment & {
	status: Exclude<SubmissionPaymentStatus, 'none'>;
} {
	return Boolean(payment) && payment?.status !== SubmissionPaymentStatus.NONE;
}

export function SubmissionPaymentLabel({
	payment,
	className
}: {
	payment: SubmissionPayment | undefined;
	className?: string;
}) {
	const t = useTranslations('client.submissions');
	if (!hasPaymentState(payment)) {
		return null;
	}
	const config = PAYMENT_LABELS[payment.status];
	const Icon = config.icon;

	return (
		<span className={cn('inline-flex items-center gap-1 text-[11px] font-medium', config.tone, className)}>
			<Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
			{t(config.labelKey)}
		</span>
	);
}

export function SubmissionPayNowLink({ payment, className }: { payment: SubmissionPayment; className?: string }) {
	const tPricing = useTranslations('pricing');

	return (
		<Link
			href={getSubmissionCheckoutPath(payment.plan)}
			className={cn(
				'inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors',
				'bg-gray-900 text-white hover:bg-gray-800 dark:bg-white dark:text-gray-900 dark:hover:bg-gray-100',
				'focus:outline-none focus-visible:ring-2 focus-visible:ring-theme-primary-500/40',
				className
			)}
		>
			<FiCreditCard className="h-3 w-3" aria-hidden="true" />
			{tPricing('PAY_NOW')}
		</Link>
	);
}

/**
 * The submitter's view. `compact` (the desktop row) shows only the link while payment is due,
 * so the status column keeps its width.
 */
export function SubmissionPaymentStatusLine({
	payment,
	compact = false,
	className
}: {
	payment: SubmissionPayment | undefined;
	compact?: boolean;
	className?: string;
}) {
	if (!hasPaymentState(payment)) {
		return null;
	}
	const isDue = payment.status === SubmissionPaymentStatus.DUE;
	if (isDue && compact) {
		return <SubmissionPayNowLink payment={payment} className={className} />;
	}

	return (
		<span className={cn('inline-flex flex-wrap items-center gap-2', className)}>
			<SubmissionPaymentLabel payment={payment} />
			{isDue && <SubmissionPayNowLink payment={payment} />}
		</span>
	);
}

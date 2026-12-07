'use client';

import { useCallback, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import type { PaymentFlow } from '@/lib/constants';
import { useDetailForm } from '@/hooks/use-detail-form';
import { useSubmitDraft } from '@/hooks/use-submit-draft';
import { useEditorFieldSync } from '@/lib/editor/hooks/use-editor-sync';
import { Container } from '../ui/container';
import type { Category, ItemData, Tag as TagType } from '@/lib/content';
import { useEditor } from '@/lib/editor/hooks/use-editor';
import { StepIndicator } from './details-form/components/step-indicator';
import { FormNavigation } from './details-form/components/form-navigation';
import { BasicInfoStep } from './details-form/steps/basic-info-step';
import { PaymentStep } from './details-form/steps/payment-step';
import { ReviewStep } from './details-form/steps/review-step';
import type { FormData } from './details-form/validation/form-validators';
import {
	STEP_DEFINITIONS,
	HEADER_CLASSES
} from './details-form/validation/form-validators';
import { GridBackground } from '../shared/decorative-bg';
import { toRelationTargetOptions } from '@/lib/item-relations-edit';

type ListingProps = {
	categories?: Category[];
	tags?: TagType[];
	items?: ItemData[];
};

interface DetailsFormProps {
	initialData?: Partial<FormData>;
	onSubmit: (data: FormData) => void;
	onBack: () => void;
	listingProps?: ListingProps;
	isSubmitting?: boolean;
}

export function DetailsForm({
	initialData = {},
	onSubmit,
	onBack,
	listingProps,
	isSubmitting = false
}: DetailsFormProps) {
	const t = useTranslations();
	const editor = useEditor();
	const listedItems = listingProps?.items;
	const relationTargets = useMemo(() => toRelationTargetOptions(listedItems ?? []), [listedItems]);

	const {
		currentStep,
		formData,
		focusedField,
		completedFields,
		animatingLinkId,
		handleInputChange,
		handleLinkChange,
		addLink,
		removeLink,
		handleTagToggle,
		handleSubmit,
		nextStep,
		prevStep,
		completedRequiredFields,
		requiredFieldsCount,
		missingRequiredFields,
		getIconComponent,
		validateStep,
		setCurrentStep,
		setFormData,
		setFocusedField
	} = useDetailForm(initialData, onSubmit);

	useEditorFieldSync(editor, formData, 'introduction', setFormData, {
		fieldName: 'introduction',
		enableLogging: true
	});

	const { saveDraftBeforeSignIn, signInCallbackUrl } = useSubmitDraft({ formData, setFormData, setCurrentStep });

	const isLastStep = currentStep === STEP_DEFINITIONS.length;
	const canProceed = validateStep(currentStep) || isLastStep;

	const handlePlanSelect = (planId: string) => {
		setFormData((prev) => ({ ...prev, selectedPlan: planId }));
	};

	// The plan step reports its flow on every change; an unchanged flow keeps the same form object.
	const handleFlowSelect = useCallback(
		(flow: PaymentFlow) => {
			setFormData((prev) => {
				if (prev.paymentFlow === flow) {
					return prev;
				}
				return { ...prev, paymentFlow: flow };
			});
		},
		[setFormData]
	);

	return (
		<div className="relative min-h-screen overflow-hidden">
			<div className="absolute inset-x-0 top-0 w-full h-[300px] flex justify-center items-start z-10">
				<GridBackground className="w-full h-full" />
			</div>
			<Container maxWidth="7xl" padding="default">
				<div className="relative z-10 px-2 py-8">
					{/* Header Section */}
					<div className={HEADER_CLASSES.wrapper}>
						<div className={HEADER_CLASSES.badge}>
							<span className={HEADER_CLASSES.badgeText}>
								{t('directory.DETAILS_FORM.STEP_INDICATOR', {
									step: currentStep
								})}
							</span>
							<span className={HEADER_CLASSES.badgeSeparator} />
							<span className={HEADER_CLASSES.badgeText}>
								{STEP_DEFINITIONS[currentStep - 1] &&
									t(STEP_DEFINITIONS[currentStep - 1].titleKey)}
							</span>
						</div>

						<h1 className={HEADER_CLASSES.title}>{t('directory.DETAILS_FORM.TITLE')}</h1>

						<p className={HEADER_CLASSES.description}>{t('directory.DETAILS_FORM.DESCRIPTION')}</p>
					</div>

					{/* Steps Indicator */}
					<div className="mb-6 animate-fade-in-up" style={{ animationDelay: '0.1s' }}>
						<div className="max-w-7xl mx-auto">
							<StepIndicator
								currentStep={currentStep}
								onStepClick={setCurrentStep}
								completedFields={completedFields}
							/>
						</div>
					</div>

					{/* Enhanced Form */}
					<form onSubmit={handleSubmit} className="space-y-8 ">
						{/* Step Content */}
						{currentStep === 1 && (
							<BasicInfoStep
								formData={formData}
								animatingLinkId={animatingLinkId}
								focusedField={focusedField}
								setFocusedField={setFocusedField}
								completedFields={completedFields}
								handleLinkChange={handleLinkChange}
								handleInputChange={handleInputChange}
								handleTagToggle={handleTagToggle}
								getIconComponent={getIconComponent}
								categories={listingProps?.categories}
								tags={listingProps?.tags}
								editor={editor}
								t={t as (key: string, values?: Record<string, unknown>) => string}
								addLink={addLink}
								removeLink={removeLink}
								setFormData={setFormData}
								relationTargets={relationTargets}
							/>
						)}

						{/* Step 2: Payment */}
						{currentStep === 2 && (
							<PaymentStep
								onSelectPlan={handlePlanSelect}
								selectedPlan={formData.selectedPlan}
								onSelectFlow={handleFlowSelect}
								selectedFlow={formData.paymentFlow}
								onBeforeSignIn={saveDraftBeforeSignIn}
								signInCallbackUrl={signInCallbackUrl}
							/>
						)}

						{/* Step 3: Review */}
						{currentStep === 3 && (
							<ReviewStep
								formData={formData}
								t={t as (key: string, values?: Record<string, unknown>) => string}
								relationTargets={relationTargets}
							/>
						)}

						{/* Navigation Buttons */}
						<FormNavigation
							currentStep={currentStep}
							canProceed={canProceed}
							completedRequiredFields={completedRequiredFields}
							requiredFieldsCount={requiredFieldsCount}
							missingRequiredFields={missingRequiredFields}
							onPrevious={prevStep}
							onNext={nextStep}
							onBack={onBack}
							isSubmitting={isSubmitting}
						/>
					</form>
				</div>
			</Container>
		</div>
	);
}

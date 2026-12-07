"use client";

import { useState, useEffect, useCallback } from 'react';
import { StepContainer } from '@/components/ui/multi-step-form';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Select, SelectItem } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Star, ExternalLink, Hash, Folder, Image as ImageIcon, FileText, Link as LinkIcon, Link2, MapPin, Wifi } from 'lucide-react';
import { ITEM_STATUSES, ItemStatus } from '@/lib/types/item';
import { useTranslations } from 'next-intl';
import { ItemCompanyManager } from '@/components/admin/items/item-company-manager';
import { useCompaniesEnabled } from '@/hooks/use-companies-enabled';
import type { LocationStepData } from './location-step';
import type { EditedRelation } from '@/lib/item-relations-edit';
import { useRelationTargetOptions } from '@/hooks/use-relation-target-options';
import { RelationSummary } from '@/components/item-relations-editor/relation-summary';
import { REJECTION_REASON_MIN_LENGTH, REVIEW_NOTES_MAX_LENGTH } from '@/lib/utils/review-notes';

export interface ReviewData {
  featured: boolean;
  status: ItemStatus;
  /** Rejection reason, sent only when this edit rejects the item */
  review_notes?: string;
}

interface ReviewStepProps {
  data: ReviewData;
  onChange: (data: ReviewData) => void;
  onValidationChange: (isValid: boolean) => void;
  /** True when this edit rejects an item that is not already rejected: a reason is then required */
  rejectionReasonRequired?: boolean;
  // All form data for review
  basicInfo: {
    id: string;
    name: string;
    slug: string;
    description: string;
  };
  mediaLinks: {
    icon_url: string;
    source_url: string;
  };
  classification: {
    category: string[];
    tags: string[];
    relations?: EditedRelation[];
  };
  location?: LocationStepData;
}

const STATUS_OPTIONS = [
  { value: ITEM_STATUSES.DRAFT, label: 'Draft', description: 'Save as draft for later editing' },
  { value: ITEM_STATUSES.PENDING, label: 'Pending Review', description: 'Submit for admin review' },
  { value: ITEM_STATUSES.APPROVED, label: 'Approved', description: 'Publish immediately (Admin only)' },
  { value: ITEM_STATUSES.REJECTED, label: 'Rejected', description: 'Mark as rejected (Admin only)' }
];

export function ReviewStep({
  data,
  onChange,
  onValidationChange,
  rejectionReasonRequired = false,
  basicInfo,
  mediaLinks,
  classification,
  location
}: ReviewStepProps) {
  const t = useTranslations('admin.ITEM_FORM');
  const tCompany = useTranslations('admin.ITEM_COMPANY');
  const tItems = useTranslations('admin.ADMIN_ITEMS_PAGE');
  const tRelations = useTranslations('itemRelationsEditor');
  const relationTargets = useRelationTargetOptions();
  const relations = classification.relations ?? [];
  const { companiesEnabled } = useCompaniesEnabled();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [touchedFields, setTouchedFields] = useState<Set<string>>(new Set());

  // Same rule as PUT /api/admin/items/{id} and the reject dialog: the trimmed reason counts. No maxLength on
  // the textarea: it would cut a long paste without a word, so an over-long reason blocks saving instead
  const reasonLength = (data.review_notes ?? '').trim().length;
  const isReasonTooLong = reasonLength > REVIEW_NOTES_MAX_LENGTH;
  const isReasonValid = reasonLength >= REJECTION_REASON_MIN_LENGTH && !isReasonTooLong;
  // Past the cap the red counter says what is wrong, so the error message shows only below it
  const showReasonError = Boolean(errors.review_notes) && !isReasonTooLong;

  const validateData = useCallback((): Record<string, string> => {
    const newErrors: Record<string, string> = {};

    if (!data.status) {
      newErrors.status = t('ERRORS.STATUS_REQUIRED');
    }

    if (rejectionReasonRequired && !isReasonValid) {
      newErrors.review_notes = tItems('REJECTION_REASON_MIN_LENGTH');
    }

    return newErrors;
  }, [data, t, tItems, rejectionReasonRequired, isReasonValid]);

  const handleFieldChange = (field: keyof ReviewData, value: boolean | string) => {
    const newData = { ...data, [field]: value };
    onChange(newData);
    setTouchedFields(prev => new Set(prev).add(field));
  };

  // Validate on data change
  useEffect(() => {
    const allErrors = validateData();

    // Only show errors for touched fields
    const visibleErrors: Record<string, string> = {};
    Object.keys(allErrors).forEach(field => {
      if (touchedFields.has(field)) {
        visibleErrors[field] = allErrors[field];
      }
    });

    setErrors(visibleErrors);
    onValidationChange(Object.keys(allErrors).length === 0);
  }, [data, touchedFields, onValidationChange, validateData]);

  const getStatusBadgeVariant = (status: ItemStatus) => {
    switch (status) {
      case ITEM_STATUSES.DRAFT:
        return 'secondary';
      case ITEM_STATUSES.PENDING:
        return 'default';
      case ITEM_STATUSES.APPROVED:
        return 'default'; // Green variant would be better but using default for now
      case ITEM_STATUSES.REJECTED:
        return 'destructive';
      default:
        return 'secondary';
    }
  };

  return (
    <StepContainer
      title={t('STEPS.REVIEW.TITLE')}
      description={t('STEPS.REVIEW.DESCRIPTION')}
    >
      <div className="space-y-8">
        {/* Settings Section */}
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">{t('STEPS.REVIEW.SETTINGS_TITLE')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Featured Toggle */}
            <div className="flex items-center justify-between">
              <div className="space-y-1">
                <Label className="text-sm font-medium flex items-center">
                  <Star className="w-4 h-4 mr-2" />
                  {t('FIELDS.FEATURED.LABEL')}
                </Label>
                <p className="text-xs text-gray-500">{t('FIELDS.FEATURED.HELP')}</p>
              </div>
              <Switch
                checked={data.featured}
                onCheckedChange={(checked) => handleFieldChange('featured', checked)}
              />
            </div>

            <Separator />

            {/* Status Selection */}
            <div className="space-y-3">
              <Label className="text-sm font-medium">
                {t('FIELDS.STATUS.LABEL')} <span className="text-red-500">*</span>
              </Label>
              <Select
                selectedKeys={data.status ? [data.status] : []}
                onSelectionChange={(keys) => handleFieldChange('status', keys[0] as ItemStatus)}
                placeholder={t('FIELDS.STATUS.PLACEHOLDER')}
                className={errors.status ? 'border-red-500' : ''}
              >
                {STATUS_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <div className="flex items-center justify-between w-full">
                      <span>{option.label}</span>
                      <Badge variant={getStatusBadgeVariant(option.value)} className="ml-2">
                        {option.value}
                      </Badge>
                    </div>
                  </SelectItem>
                ))}
              </Select>
              {errors.status && (
                <p className="text-sm text-red-600">{errors.status}</p>
              )}
              {data.status && (
                <p className="text-xs text-gray-600">
                  {STATUS_OPTIONS.find(opt => opt.value === data.status)?.description}
                </p>
              )}
            </div>

            {/* Rejection reason: the submitter reads it, so a rejection made here needs one */}
            {rejectionReasonRequired && (
              <div className="space-y-2">
                <Label htmlFor="review_notes" className="text-sm font-medium">
                  {tItems('REJECTION_REASON_LABEL')} <span className="text-red-500">*</span>
                </Label>
                <p className="text-xs text-gray-500">{tItems('REJECT_MODAL_DESCRIPTION')}</p>
                <textarea
                  id="review_notes"
                  value={data.review_notes ?? ''}
                  onChange={(e) => handleFieldChange('review_notes', e.target.value)}
                  placeholder={tItems('REJECTION_REASON_PLACEHOLDER')}
                  rows={4}
                  aria-invalid={Boolean(errors.review_notes) || isReasonTooLong}
                  aria-describedby={
                    showReasonError ? 'review_notes_count review_notes_error' : 'review_notes_count'
                  }
                  className={`w-full px-3 py-2 border rounded-md text-sm transition-colors focus:outline-hidden focus:ring-2 focus:ring-blue-500 focus:border-blue-500 ${
                    errors.review_notes || isReasonTooLong
                      ? 'border-red-300 bg-red-50 dark:bg-red-900/20 dark:border-red-700'
                      : 'border-gray-300 dark:border-white/8 bg-white dark:bg-white/8 text-gray-900 dark:text-white'
                  }`}
                />
                <p
                  id="review_notes_count"
                  className={`text-xs text-right ${isReasonTooLong ? 'text-red-500' : 'text-gray-400 dark:text-gray-500'}`}
                >
                  {reasonLength}/{REVIEW_NOTES_MAX_LENGTH}
                </p>
                {showReasonError && (
                  <p id="review_notes_error" className="text-sm text-red-600">{errors.review_notes}</p>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Review Summary */}
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">{t('STEPS.REVIEW.SUMMARY_TITLE')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Basic Information */}
            <div className="space-y-3">
              <h4 className="font-medium flex items-center text-gray-900 dark:text-gray-100">
                <FileText className="w-4 h-4 mr-2" />
                {t('STEPS.BASIC_INFO.TITLE')}
              </h4>
              <div className="bg-gray-50 dark:bg-white/5 rounded-lg p-4 space-y-2">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <span className="text-xs font-medium text-gray-600 dark:text-gray-400">ID:</span>
                    <p className="text-sm font-mono bg-white dark:bg-white/8 text-gray-900 dark:text-gray-100 px-2 py-1 rounded-sm border border-gray-200 dark:border-white/8">
                      {basicInfo.id || t('STEPS.REVIEW.NOT_SET')}
                    </p>
                  </div>
                  <div>
                    <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Name:</span>
                    <p className="text-sm text-gray-900 dark:text-gray-100">{basicInfo.name || t('STEPS.REVIEW.NOT_SET')}</p>
                  </div>
                  <div>
                    <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Slug:</span>
                    <p className="text-sm font-mono bg-white dark:bg-white/8 text-gray-900 dark:text-gray-100 px-2 py-1 rounded-sm border border-gray-200 dark:border-white/8">
                      {basicInfo.slug || t('STEPS.REVIEW.NOT_SET')}
                    </p>
                  </div>
                </div>
                <div>
                  <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Description:</span>
                  <p className="text-sm text-gray-900 dark:text-gray-100 mt-1 p-3 bg-white dark:bg-white/8 rounded-sm border border-gray-200 dark:border-white/8 max-h-20 overflow-y-auto scrollbar-thin scrollbar-track-transparent scrollbar-thumb-gray-400/40 dark:scrollbar-thumb-gray-500/40 scrollbar-thumb-rounded-full [&::-webkit-scrollbar]:w-1">
                    {basicInfo.description || t('STEPS.REVIEW.NOT_SET')}
                  </p>
                </div>
              </div>
            </div>

            <Separator />

            {/* Media & Links */}
            <div className="space-y-3">
              <h4 className="font-medium flex items-center text-gray-900 dark:text-gray-100">
                <LinkIcon className="w-4 h-4 mr-2" />
                {t('STEPS.MEDIA_LINKS.TITLE')}
              </h4>
              <div className="bg-gray-50 dark:bg-white/5 rounded-lg p-4 space-y-3">
                <div className="flex items-center gap-4">
                  <div className="w-12 h-12 border border-gray-200 dark:border-white/8 rounded-lg bg-white dark:bg-white/8 flex items-center justify-center">
                    {mediaLinks.icon_url ? (
                      <img
                        src={mediaLinks.icon_url}
                        alt={`${basicInfo.name || 'Item'} icon`}
                        className="w-8 h-8 object-contain rounded-sm"
                      />
                    ) : (
                      <ImageIcon className="w-4 h-4 text-gray-400" />
                    )}
                  </div>
                  <div className="flex-1">
                    <div className="grid grid-cols-1 gap-2">
                      <div>
                        <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Icon URL:</span>
                        <p className="text-sm text-gray-900 dark:text-gray-100 truncate">
                          {mediaLinks.icon_url || t('STEPS.REVIEW.NOT_SET')}
                        </p>
                      </div>
                      <div>
                        <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Source URL:</span>
                        <div className="flex items-center gap-2">
                          <p className="text-sm text-gray-900 dark:text-gray-100 truncate flex-1">
                            {mediaLinks.source_url || t('STEPS.REVIEW.NOT_SET')}
                          </p>
                          {mediaLinks.source_url && (
                            <ExternalLink className="w-3 h-3 text-gray-400" />
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <Separator />

            {/* Classification */}
            <div className="space-y-3">
              <h4 className="font-medium flex items-center text-gray-900 dark:text-gray-100">
                <Hash className="w-4 h-4 mr-2" />
                {t('STEPS.CLASSIFICATION.TITLE')}
              </h4>
              <div className="bg-gray-50 dark:bg-white/5 rounded-lg p-4 space-y-4">
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <Folder className="w-4 h-4 text-gray-600 dark:text-gray-400" />
                    <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Categories:</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {classification.category.length > 0 ? (
                      classification.category.map((cat) => (
                        <Badge key={cat} variant="secondary">
                          {cat}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-sm text-gray-500 dark:text-gray-400">{t('STEPS.REVIEW.NOT_SET')}</span>
                    )}
                  </div>
                </div>
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <Hash className="w-4 h-4 text-gray-600 dark:text-gray-400" />
                    <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Tags:</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {classification.tags.length > 0 ? (
                      classification.tags.map((tag) => (
                        <Badge key={tag} variant="outline">
                          #{tag}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-sm text-gray-500 dark:text-gray-400">{t('STEPS.REVIEW.NOT_SET')}</span>
                    )}
                  </div>
                </div>
                {relations.length > 0 && (
                  <div>
                    <div className="flex items-center gap-2 mb-2">
                      <Link2 className="w-4 h-4 text-gray-600 dark:text-gray-400" />
                      <span className="text-xs font-medium text-gray-600 dark:text-gray-400">{tRelations('TITLE')}</span>
                    </div>
                    <RelationSummary relations={relations} options={relationTargets.data ?? []} />
                  </div>
                )}
              </div>
            </div>

            {/* Location */}
            {location && (
              <>
                <Separator />
                <div className="space-y-3">
                  <h4 className="font-medium flex items-center text-gray-900 dark:text-gray-100">
                    <MapPin className="w-4 h-4 mr-2" />
                    {t('STEPS.LOCATION.TITLE')}
                  </h4>
                  <div className="bg-gray-50 dark:bg-white/5 rounded-lg p-4 space-y-2">
                    {location.is_remote ? (
                      <div className="flex items-center gap-2">
                        <Wifi className="w-4 h-4 text-blue-500" />
                        <span className="text-sm text-gray-700 dark:text-gray-300">
                          {t('STEPS.LOCATION.SUMMARY_REMOTE')}
                        </span>
                      </div>
                    ) : (location.address || location.city || location.state || location.country || location.latitude !== undefined || location.longitude !== undefined) ? (
                      <div className="text-sm text-gray-700 dark:text-gray-300 space-y-1">
                        {location.address && (
                          <p>
                            <span className="text-xs font-medium text-gray-600 dark:text-gray-400">
                              {t('STEPS.LOCATION.SUMMARY_ADDRESS')}:
                            </span>{' '}
                            {location.address}
                          </p>
                        )}
                        {(location.city || location.state || location.country) && (
                          <p>
                            <span className="text-xs font-medium text-gray-600 dark:text-gray-400">
                              {t('STEPS.LOCATION.SUMMARY_LOCATION')}:
                            </span>{' '}
                            {[location.city, location.state, location.country].filter(Boolean).join(', ')}
                          </p>
                        )}
                        {location.latitude !== undefined && location.longitude !== undefined && (
                          <p>
                            <span className="text-xs font-medium text-gray-600 dark:text-gray-400">
                              {t('STEPS.LOCATION.SUMMARY_COORDINATES')}:
                            </span>{' '}
                            {location.latitude.toFixed(6)}, {location.longitude.toFixed(6)}
                          </p>
                        )}
                        {location.service_area && (
                          <p>
                            <span className="text-xs font-medium text-gray-600 dark:text-gray-400">
                              {t('STEPS.LOCATION.SUMMARY_SERVICE_AREA')}:
                            </span>{' '}
                            {t(`STEPS.LOCATION.SERVICE_AREA_OPTIONS.${location.service_area.toUpperCase()}`)}
                          </p>
                        )}
                      </div>
                    ) : (
                      <span className="text-sm text-gray-500 dark:text-gray-400">{t('STEPS.REVIEW.NOT_SET')}</span>
                    )}
                  </div>
                </div>
              </>
            )}
          </CardContent>
        </Card>

        {/* Company Assignment - Only show in edit mode when item has a slug and companies are enabled */}
        {companiesEnabled && basicInfo.slug && (
          <div className="space-y-3">
            <h4 className="font-medium text-gray-900 dark:text-gray-100">
              {tCompany('TITLE')}
            </h4>
            <ItemCompanyManager itemSlug={basicInfo.slug} />
          </div>
        )}
      </div>
    </StepContainer>
  );
}
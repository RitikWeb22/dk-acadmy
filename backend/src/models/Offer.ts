import mongoose, { Schema, Document } from 'mongoose';

export interface IOffer extends Document {
  offerType: 'banner' | 'popup' | 'item_discount';
  title: string;
  tagText?: string;
  message?: string;
  linkText?: string;
  linkUrl?: string;
  ctaActionType?: 'link' | 'form_popup';
  formConfig?: {
    title?: string;
    subtitle?: string;
    submitText?: string;
    whatsappNumber?: string;
    thankYouTitle?: string;
    thankYouMessage?: string;
    autoCloseSeconds?: number;
    fields?: Array<{
      id: string;
      label: string;
      type: 'text' | 'tel' | 'email' | 'select' | 'radio' | 'textarea';
      placeholder?: string;
      required?: boolean;
      options?: string[];
    }>;
  };
  imageUrl?: string;
  buttonText?: string;
  audience?: 'all' | 'guest_only' | 'loggedin_only';
  frequency?: 'every_visit' | 'once_per_session' | 'once_per_day';
  badgeText?: string;
  discountType?: 'percent' | 'flat';
  discountValue?: number;
  hasDiscount?: boolean;
  couponCode?: string;
  discountBadge?: string;
  autoApplyOnRedirect?: boolean;
  targetScope?: 'all' | 'courses' | 'test-series' | 'custom';
  applicableItemIds?: string[];
  isActive: boolean;
  startDate?: Date;
  endDate?: Date;
  priority?: number;
  createdAt: Date;
  updatedAt: Date;
}

const offerSchema = new Schema<IOffer>(
  {
    offerType: {
      type: String,
      enum: ['banner', 'popup', 'item_discount'],
      required: true,
      index: true
    },
    title: {
      type: String,
      required: true,
      trim: true
    },
    tagText: {
      type: String,
      trim: true,
      default: ''
    },
    message: {
      type: String,
      trim: true,
      default: ''
    },
    linkText: {
      type: String,
      trim: true,
      default: 'View Offer'
    },
    linkUrl: {
      type: String,
      trim: true,
      default: '/courses'
    },
    ctaActionType: {
      type: String,
      enum: ['link', 'form_popup'],
      default: 'link'
    },
    formConfig: {
      type: Schema.Types.Mixed,
      default: null
    },
    imageUrl: {
      type: String,
      trim: true,
      default: ''
    },
    buttonText: {
      type: String,
      trim: true,
      default: 'Avail Offer Now'
    },
    audience: {
      type: String,
      enum: ['all', 'guest_only', 'loggedin_only'],
      default: 'all'
    },
    frequency: {
      type: String,
      enum: ['every_visit', 'once_per_session', 'once_per_day'],
      default: 'once_per_session'
    },
    badgeText: {
      type: String,
      trim: true,
      default: ''
    },
    discountType: {
      type: String,
      enum: ['percent', 'flat'],
      default: 'percent'
    },
    discountValue: {
      type: Number,
      default: 0
    },
    hasDiscount: {
      type: Boolean,
      default: false
    },
    couponCode: {
      type: String,
      trim: true,
      default: ''
    },
    discountBadge: {
      type: String,
      trim: true,
      default: ''
    },
    autoApplyOnRedirect: {
      type: Boolean,
      default: true
    },
    targetScope: {
      type: String,
      enum: ['all', 'courses', 'test-series', 'custom'],
      default: 'all'
    },
    applicableItemIds: [{
      type: String,
      trim: true
    }],
    isActive: {
      type: Boolean,
      default: true,
      index: true
    },
    startDate: {
      type: Date
    },
    endDate: {
      type: Date
    },
    priority: {
      type: Number,
      default: 1
    }
  },
  {
    timestamps: true
  }
);

offerSchema.index({ offerType: 1, isActive: 1 });

export const Offer = mongoose.model<IOffer>('Offer', offerSchema);


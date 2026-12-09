import mongoose, { Schema, Document } from 'mongoose';

export interface ICouponRedemption extends Document {
  couponId: mongoose.Types.ObjectId;
  couponCode: string;
  userId?: mongoose.Types.ObjectId;
  studentEmail?: string;
  orderId: string;
  courseId: string;
  discountAmount: number;
  status: 'RESERVED' | 'REDEEMED' | 'RELEASED';
  createdAt: Date;
  updatedAt: Date;
}

const couponRedemptionSchema = new Schema<ICouponRedemption>(
  {
    couponId: { type: Schema.Types.ObjectId, ref: 'Coupon', required: true, index: true },
    couponCode: { type: String, required: true, uppercase: true, trim: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    studentEmail: { type: String, trim: true, lowercase: true },
    orderId: { type: String, required: true, unique: true, index: true },
    courseId: { type: String, required: true },
    discountAmount: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['RESERVED', 'REDEEMED', 'RELEASED'],
      default: 'RESERVED',
      index: true
    }
  },
  {
    timestamps: true
  }
);

// Prevent duplicate redemptions per authenticated user for the same coupon
couponRedemptionSchema.index(
  { couponCode: 1, userId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      userId: { $exists: true },
      status: { $in: ['RESERVED', 'REDEEMED'] }
    }
  }
);

// Prevent duplicate redemptions per student email for the same coupon
couponRedemptionSchema.index(
  { couponCode: 1, studentEmail: 1 },
  {
    unique: true,
    partialFilterExpression: {
      studentEmail: { $type: 'string' },
      status: { $in: ['RESERVED', 'REDEEMED'] }
    }
  }
);

export const CouponRedemption = mongoose.model<ICouponRedemption>('CouponRedemption', couponRedemptionSchema);

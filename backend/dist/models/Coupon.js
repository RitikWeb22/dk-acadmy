import mongoose, { Schema } from 'mongoose';
const couponSchema = new Schema({
    code: {
        type: String,
        required: true,
        unique: true,
        uppercase: true,
        trim: true,
        index: true
    },
    discountType: {
        type: String,
        enum: ['percent', 'flat'],
        default: 'percent',
        required: true
    },
    discountValue: {
        type: Number,
        required: true,
        min: [1, 'Discount value must be at least 1'],
        validate: {
            validator: function (val) {
                if (!Number.isFinite(val) || val <= 0)
                    return false;
                if (this.discountType === 'percent')
                    return val <= 100;
                return true;
            },
            message: 'Percent discount cannot exceed 100%'
        }
    },
    label: {
        type: String,
        required: true,
        trim: true
    },
    description: {
        type: String,
        default: ''
    },
    usageLimit: {
        type: Number,
        required: true,
        min: [1, 'Usage limit must be at least 1'],
        max: [1000000, 'Usage limit exceeds maximum allowed ceiling'],
        default: 50,
        validate: {
            validator: Number.isInteger,
            message: 'Usage limit must be a positive integer'
        }
    },
    usedCount: {
        type: Number,
        default: 0,
        min: [0, 'Used count cannot be negative'],
        validate: {
            validator: Number.isInteger,
            message: 'Used count must be a non-negative integer'
        }
    },
    minCoursePrice: {
        type: Number,
        default: 0,
        min: [0, 'Minimum course price cannot be negative']
    },
    maxDiscountAmount: {
        type: Number,
        min: [0, 'Maximum discount amount cannot be negative']
    },
    applicableCourses: [{
            type: String,
            trim: true
        }],
    isActive: {
        type: Boolean,
        default: true,
        index: true
    },
    expiryDate: {
        type: Date
    }
}, {
    timestamps: true
});
couponSchema.index({ code: 1, isActive: 1 });
export const Coupon = mongoose.model('Coupon', couponSchema);

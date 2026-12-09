import mongoose, { Schema } from 'mongoose';
const orderSchema = new Schema({
    orderId: { type: String, required: true, unique: true, index: true },
    paymentId: { type: String, index: true },
    signature: { type: String, select: false },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    studentName: { type: String, required: true, trim: true },
    studentEmail: { type: String, required: true, trim: true, lowercase: true },
    studentPhone: { type: String, trim: true },
    parentDetails: {
        relation: { type: String, trim: true },
        name: { type: String, trim: true },
        phone: { type: String, trim: true },
        altPhone: { type: String, trim: true },
        email: { type: String, trim: true, lowercase: true }
    },
    address: {
        houseNo: { type: String, trim: true },
        area: { type: String, trim: true },
        city: { type: String, trim: true },
        state: { type: String, trim: true },
        pincode: { type: String, trim: true }
    },
    courseId: { type: String, required: true, index: true },
    courseTitle: { type: String, required: true },
    quantity: {
        type: Number,
        required: true,
        default: 1,
        min: [1, 'Quantity must be at least 1'],
        max: [1, 'Quantity cannot exceed 1 per enrollment order'],
        validate: {
            validator: Number.isInteger,
            message: 'Quantity must be a positive integer'
        }
    },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    status: {
        type: String,
        enum: ['SUCCESS', 'PENDING', 'FAILED', 'REFUNDED'],
        default: 'PENDING',
        index: true
    },
    refundAmount: {
        type: Number,
        default: 0,
        min: [0, 'Refund amount cannot be negative'],
        validate: {
            validator: function (val) {
                if (val === undefined || val === null)
                    return true;
                if (!Number.isFinite(val) || val < 0)
                    return false;
                if (typeof this.amount === 'number') {
                    return val <= this.amount;
                }
                return true;
            },
            message: 'Refund amount cannot exceed the original order amount'
        }
    },
    paymentGateway: { type: String, enum: ['Razorpay', 'Direct', 'Manual'], default: 'Razorpay' },
    notes: { type: Schema.Types.Mixed }
}, {
    timestamps: true
});
orderSchema.index({ userId: 1, createdAt: -1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ studentEmail: 1, createdAt: -1 });
export const Order = mongoose.model('Order', orderSchema);

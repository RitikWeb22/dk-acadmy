import { Coupon } from '../models/Coupon.js';
const SEED_COUPONS = [
    {
        code: 'DKSIR10',
        discountType: 'percent',
        discountValue: 10,
        label: '10% OFF Welcome Discount',
        description: 'Welcome discount for new admissions at DK Academy',
        usageLimit: 100,
        usedCount: 14,
        minCoursePrice: 1000,
        isActive: true
    },
    {
        code: 'EARLYBIRD',
        discountType: 'percent',
        discountValue: 15,
        label: '15% OFF Early Bird Enrollment',
        description: 'Early admission scholarship concession',
        usageLimit: 50,
        usedCount: 28,
        minCoursePrice: 2000,
        isActive: true
    },
    {
        code: 'DKSIR1000',
        discountType: 'flat',
        discountValue: 1000,
        label: '₹1,000 Flat Mentor Concession',
        description: 'Direct mentor fee concession for JEE batches',
        usageLimit: 30,
        usedCount: 9,
        minCoursePrice: 5000,
        isActive: true
    }
];
export const getAllCoupons = async (_req, res) => {
    try {
        const count = await Coupon.countDocuments();
        if (count === 0) {
            await Coupon.insertMany(SEED_COUPONS);
        }
        const coupons = await Coupon.find().sort({ createdAt: -1 });
        res.status(200).json({ success: true, count: coupons.length, data: coupons });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const getActiveCoupons = async (_req, res) => {
    try {
        const count = await Coupon.countDocuments();
        if (count === 0) {
            await Coupon.insertMany(SEED_COUPONS);
        }
        const now = new Date();
        const coupons = await Coupon.find({ isActive: true })
            .select('code discountType discountValue label description minCoursePrice maxDiscountAmount applicableCourses expiryDate usageLimit usedCount isActive')
            .sort({ createdAt: -1 });
        const activeCoupons = coupons
            .filter((c) => {
            const notExpired = !c.expiryDate || new Date(c.expiryDate) > now;
            const withinLimit = !c.usageLimit || c.usedCount < c.usageLimit;
            return notExpired && withinLimit;
        })
            .map((c) => ({
            _id: c._id,
            code: c.code,
            discountType: c.discountType,
            discountValue: c.discountValue,
            label: c.label,
            description: c.description,
            minCoursePrice: c.minCoursePrice,
            maxDiscountAmount: c.maxDiscountAmount,
            applicableCourses: c.applicableCourses,
            expiryDate: c.expiryDate,
            isActive: c.isActive
        }));
        res.status(200).json({ success: true, count: activeCoupons.length, data: activeCoupons });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const createCoupon = async (req, res) => {
    try {
        const { code, discountType = 'percent', discountValue, label, description, usageLimit = 50, minCoursePrice = 0, maxDiscountAmount, applicableCourses, expiryDate, isActive = true } = req.body;
        if (!code || !code.trim()) {
            res.status(400).json({ success: false, message: 'Coupon code is required' });
            return;
        }
        if (!discountValue || Number(discountValue) <= 0) {
            res.status(400).json({ success: false, message: 'Discount value must be greater than 0' });
            return;
        }
        const formattedCode = code.trim().toUpperCase();
        const existing = await Coupon.findOne({ code: formattedCode });
        if (existing) {
            res.status(400).json({ success: false, message: `Coupon with code "${formattedCode}" already exists` });
            return;
        }
        const newCoupon = await Coupon.create({
            code: formattedCode,
            discountType,
            discountValue: Number(discountValue),
            label: label?.trim() || (discountType === 'percent' ? `${discountValue}% OFF Discount` : `₹${discountValue} Flat Discount`),
            description: description?.trim() || '',
            usageLimit: Number(usageLimit) > 0 ? Number(usageLimit) : 50,
            usedCount: 0,
            minCoursePrice: Number(minCoursePrice) || 0,
            maxDiscountAmount: maxDiscountAmount ? Number(maxDiscountAmount) : undefined,
            applicableCourses: Array.isArray(applicableCourses) ? applicableCourses : [],
            isActive: Boolean(isActive),
            expiryDate: expiryDate ? new Date(expiryDate) : undefined
        });
        res.status(201).json({
            success: true,
            message: `Coupon "${formattedCode}" created with limit of ${newCoupon.usageLimit} students`,
            data: newCoupon
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const updateCoupon = async (req, res) => {
    try {
        const id = String(req.params.id);
        const allowedFields = [
            'code',
            'discountType',
            'discountValue',
            'label',
            'description',
            'usageLimit',
            'minCoursePrice',
            'maxDiscountAmount',
            'applicableCourses',
            'expiryDate',
            'isActive'
        ];
        const updates = {};
        for (const key of allowedFields) {
            if (req.body[key] !== undefined) {
                updates[key] = req.body[key];
            }
        }
        if (updates.code !== undefined) {
            updates.code = String(updates.code).trim().toUpperCase();
        }
        if (updates.discountValue !== undefined && Number(updates.discountValue) <= 0) {
            res.status(400).json({ success: false, message: 'Discount value must be greater than 0' });
            return;
        }
        const updated = await Coupon.findOneAndUpdate({ $or: [{ _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }, { code: id.toUpperCase() }] }, { $set: updates }, { returnDocument: 'after', runValidators: true });
        if (!updated) {
            res.status(404).json({ success: false, message: 'Coupon not found' });
            return;
        }
        res.status(200).json({ success: true, message: 'Coupon updated successfully', data: updated });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const deleteCoupon = async (req, res) => {
    try {
        const id = String(req.params.id);
        const deleted = await Coupon.findOneAndDelete({
            $or: [{ _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }, { code: id.toUpperCase() }]
        });
        if (!deleted) {
            res.status(404).json({ success: false, message: 'Coupon not found' });
            return;
        }
        res.status(200).json({ success: true, message: `Coupon "${deleted.code}" deleted successfully` });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const validateAndApplyCoupon = async (req, res) => {
    try {
        const { code, coursePrice = 0, courseId, apply = false } = req.body;
        if (!code) {
            res.status(400).json({ success: false, message: 'Please provide a coupon code' });
            return;
        }
        const formattedCode = String(code).trim().toUpperCase();
        let coupon = await Coupon.findOne({ code: formattedCode });
        if (!coupon) {
            res.status(404).json({ success: false, message: 'Invalid coupon code. Please check and try again.' });
            return;
        }
        if (!coupon.isActive) {
            res.status(400).json({ success: false, message: 'This coupon is currently inactive.' });
            return;
        }
        if (coupon.expiryDate && new Date() > new Date(coupon.expiryDate)) {
            res.status(400).json({ success: false, message: 'This coupon code has expired.' });
            return;
        }
        // Crucial check: Usage Limit
        if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
            res.status(400).json({
                success: false,
                message: `This coupon has reached its maximum limit (${coupon.usageLimit} students). No more redemptions allowed.`
            });
            return;
        }
        // Security (H-09): Enforce applicableCourses restriction when configured on the coupon
        const applicableList = Array.isArray(coupon.applicableCourses)
            ? coupon.applicableCourses.map((c) => String(c).trim()).filter(Boolean)
            : [];
        if (applicableList.length > 0 && !applicableList.includes('ALL')) {
            const reqCourseId = courseId ? String(courseId).trim() : '';
            if (!reqCourseId || !applicableList.includes(reqCourseId)) {
                res.status(400).json({
                    success: false,
                    message: 'This coupon code is not applicable to the selected course.'
                });
                return;
            }
        }
        const price = Number(coursePrice) || 0;
        if (coupon.minCoursePrice && coupon.minCoursePrice > 0 && price < coupon.minCoursePrice) {
            res.status(400).json({
                success: false,
                message: `This coupon is valid on course prices of ₹${coupon.minCoursePrice.toLocaleString('en-IN')} or above.`
            });
            return;
        }
        // Calculate discount
        let discountAmount = 0;
        if (coupon.discountType === 'percent') {
            discountAmount = Math.round((price * coupon.discountValue) / 100);
            if (coupon.maxDiscountAmount && discountAmount > coupon.maxDiscountAmount) {
                discountAmount = coupon.maxDiscountAmount;
            }
        }
        else {
            discountAmount = Math.min(coupon.discountValue, price);
        }
        // Security (H-09): Prevent coupon exhaustion DoS — direct apply:true mutation requires ADMIN/SUPER_ADMIN
        if (apply === true) {
            const roleUpper = String(req.user?.role || '').toUpperCase();
            if (!req.user) {
                res.status(401).json({
                    success: false,
                    message: 'Authentication required to apply coupon redemption.'
                });
                return;
            }
            if (!['ADMIN', 'SUPER_ADMIN', 'DIRECTOR'].includes(roleUpper)) {
                res.status(403).json({
                    success: false,
                    message: 'Coupon usage is finalized automatically upon payment verification.'
                });
                return;
            }
            const updatedCoupon = await Coupon.findOneAndUpdate({
                _id: coupon._id,
                isActive: true,
                $or: [{ usageLimit: { $lte: 0 } }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }]
            }, { $inc: { usedCount: 1 } }, { returnDocument: 'after' });
            if (!updatedCoupon) {
                res.status(400).json({
                    success: false,
                    message: `This coupon has reached its maximum limit (${coupon.usageLimit} students). No more redemptions allowed.`
                });
                return;
            }
            coupon = updatedCoupon;
        }
        res.status(200).json({
            success: true,
            message: `✓ Coupon ${coupon.code} applied! ${coupon.label}`,
            data: {
                code: coupon.code,
                discountType: coupon.discountType,
                discountValue: coupon.discountValue,
                discountAmount,
                finalPayable: Math.max(0, price - discountAmount),
                label: coupon.label,
                usedCount: coupon.usedCount,
                usageLimit: coupon.usageLimit,
                remainingUses: Math.max(0, coupon.usageLimit - coupon.usedCount)
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

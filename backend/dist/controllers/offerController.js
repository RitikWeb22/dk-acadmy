import mongoose from 'mongoose';
import { Offer } from '../models/Offer.js';
import { cacheDel, cacheCoalescedFetch } from '../config/redis.js';
import { broadcastOfferUpdated, broadcastOfferDeleted } from '../sockets/socket.js';
const SEED_OFFERS = [
    {
        offerType: 'banner',
        title: 'Top Announcement Banner',
        tagText: 'SPECIAL ADMISSION ALERT',
        message: 'JEE Main & Advanced 2026-27 Batches Open! Avail up to 90% Merit Scholarship + Comprehensive Study Material.',
        linkText: 'Explore Batches',
        linkUrl: '/courses',
        isActive: false,
        priority: 1
    },
    {
        offerType: 'popup',
        title: 'DK Sir Flagship Batch - Limited Admission Offer!',
        tagText: 'EXCLUSIVE SCHOLARSHIP',
        message: 'Get direct mentorship under Dharmendra Kumar (DK Sir) with 20-30s math inspection shortcuts, daily DPPs & CBT test series.',
        imageUrl: '/img/dk-results-banner.jpeg',
        buttonText: 'Claim Scholarship & Enroll Now',
        linkUrl: '/courses',
        audience: 'all',
        frequency: 'once_per_session',
        isActive: false,
        priority: 1
    },
    {
        offerType: 'item_discount',
        title: 'IIT-JEE Merit Flash Sale',
        badgeText: '🔥 MERIT SALE 25% OFF',
        discountType: 'percent',
        discountValue: 25,
        targetScope: 'all',
        applicableItemIds: [],
        message: 'Instant 25% discount applied across all premium flagship courses and CBT mock series.',
        isActive: false,
        priority: 1
    }
];
const OFFERS_CACHE_KEY = 'offers:all';
const OFFERS_CACHE_TTL_SECONDS = 300; // 5 minutes; actively invalidated on writes
export const invalidateOffersCache = async () => {
    await cacheDel(OFFERS_CACHE_KEY);
};
export const getAllOffers = async (_req, res) => {
    try {
        if (mongoose.connection.readyState !== 1) {
            const bannerOffer = SEED_OFFERS.find((o) => o.offerType === 'banner') || null;
            const popupOffer = SEED_OFFERS.find((o) => o.offerType === 'popup') || null;
            const itemOffers = SEED_OFFERS.filter((o) => o.offerType === 'item_discount');
            res.status(200).json({
                success: true,
                data: { all: SEED_OFFERS, bannerOffer, popupOffer, itemOffers }
            });
            return;
        }
        const { data: resultData, fromCache } = await cacheCoalescedFetch(OFFERS_CACHE_KEY, OFFERS_CACHE_TTL_SECONDS, async () => {
            const offers = await Offer.find()
                .sort({ priority: 1, updatedAt: -1, createdAt: -1 })
                .lean()
                .maxTimeMS(2500);
            const bannerOffer = offers.find((o) => o.offerType === 'banner') || null;
            const popupOffer = offers.find((o) => o.offerType === 'popup') || null;
            const itemOffers = offers.filter((o) => o.offerType === 'item_discount');
            return {
                all: offers.length > 0 ? offers : SEED_OFFERS,
                bannerOffer: bannerOffer ? bannerOffer : (offers.length > 0 ? null : (SEED_OFFERS.find((o) => o.offerType === 'banner') || null)),
                popupOffer: popupOffer ? popupOffer : (offers.length > 0 ? null : (SEED_OFFERS.find((o) => o.offerType === 'popup') || null)),
                itemOffers: itemOffers.length > 0 ? itemOffers : (offers.length > 0 ? [] : SEED_OFFERS.filter((o) => o.offerType === 'item_discount'))
            };
        });
        res.status(200).json({
            success: true,
            data: resultData,
            ...(fromCache ? { fromCache: true } : {})
        });
    }
    catch (error) {
        const bannerOffer = SEED_OFFERS.find((o) => o.offerType === 'banner') || null;
        const popupOffer = SEED_OFFERS.find((o) => o.offerType === 'popup') || null;
        const itemOffers = SEED_OFFERS.filter((o) => o.offerType === 'item_discount');
        res.status(200).json({
            success: true,
            data: { all: SEED_OFFERS, bannerOffer, popupOffer, itemOffers },
            isFallback: true
        });
    }
};
export const createOrUpdateOffer = async (req, res) => {
    try {
        const { id, _id } = req.body;
        const offerId = (id || _id);
        // Security (H-14): Explicit field allowlist matching the Offer schema prevents mass assignment
        const ALLOWED_OFFER_FIELDS = [
            'offerType',
            'title',
            'tagText',
            'message',
            'linkText',
            'linkUrl',
            'ctaActionType',
            'formConfig',
            'imageUrl',
            'buttonText',
            'audience',
            'frequency',
            'badgeText',
            'discountType',
            'discountValue',
            'hasDiscount',
            'couponCode',
            'discountBadge',
            'autoApplyOnRedirect',
            'targetScope',
            'applicableItemIds',
            'isActive',
            'startDate',
            'endDate',
            'priority'
        ];
        const offerData = {};
        for (const field of ALLOWED_OFFER_FIELDS) {
            if (req.body[field] !== undefined) {
                if (field === 'startDate' || field === 'endDate') {
                    const rawDate = req.body[field];
                    if (!rawDate || (typeof rawDate === 'object' && !(rawDate instanceof Date))) {
                        continue;
                    }
                    const parsed = new Date(rawDate);
                    if (Number.isNaN(parsed.getTime()))
                        continue;
                    offerData[field] = parsed;
                }
                else {
                    offerData[field] = req.body[field];
                }
            }
        }
        if (!offerData.title || typeof offerData.title !== 'string' || !offerData.title.trim()) {
            res.status(400).json({ success: false, message: 'Offer title is required' });
            return;
        }
        let existingOffer = null;
        if (offerId && mongoose.isValidObjectId(offerId)) {
            existingOffer = await Offer.findById(offerId);
        }
        if (!existingOffer && offerData.offerType) {
            existingOffer = await Offer.findOne({ offerType: offerData.offerType });
        }
        if (existingOffer) {
            const now = new Date();
            const setPayload = {
                ...offerData,
                updatedAt: now
            };
            // Repair legacy corrupted createdAt/updatedAt stored as {} in MongoDB
            const rawCreated = existingOffer._doc?.createdAt ?? existingOffer.createdAt;
            if (!(rawCreated instanceof Date) || Number.isNaN(rawCreated.getTime())) {
                setPayload.createdAt = now;
            }
            const updatedOffer = await Offer.findByIdAndUpdate(existingOffer._id, { $set: setPayload }, { new: true, runValidators: true });
            if (offerData.offerType) {
                await Offer.deleteMany({ offerType: offerData.offerType, _id: { $ne: existingOffer._id } });
            }
            await invalidateOffersCache();
            broadcastOfferUpdated(updatedOffer || existingOffer);
            res.status(200).json({ success: true, message: 'Offer updated successfully', data: updatedOffer || existingOffer });
            return;
        }
        const newOffer = await Offer.create(offerData);
        if (offerData.offerType) {
            await Offer.deleteMany({ offerType: offerData.offerType, _id: { $ne: newOffer._id } });
        }
        await invalidateOffersCache();
        broadcastOfferUpdated(newOffer);
        res.status(201).json({ success: true, message: 'Offer created successfully', data: newOffer });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const toggleOfferStatus = async (req, res) => {
    try {
        const { id } = req.params;
        let offer = null;
        if (mongoose.isValidObjectId(id)) {
            offer = await Offer.findById(id);
        }
        if (!offer) {
            const normalizedType = id.includes('banner')
                ? 'banner'
                : id.includes('popup')
                    ? 'popup'
                    : id.includes('item')
                        ? 'item_discount'
                        : null;
            if (normalizedType) {
                offer = await Offer.findOne({ offerType: normalizedType });
                if (!offer) {
                    const seed = SEED_OFFERS.find((s) => s.offerType === normalizedType);
                    if (seed) {
                        offer = (await Offer.create(seed));
                    }
                }
            }
        }
        if (!offer) {
            res.status(404).json({ success: false, message: 'Offer not found' });
            return;
        }
        const now = new Date();
        const nextActive = !offer.isActive;
        const setPayload = {
            isActive: nextActive,
            updatedAt: now
        };
        const rawCreated = offer._doc?.createdAt ?? offer.createdAt;
        if (!(rawCreated instanceof Date) || Number.isNaN(rawCreated.getTime())) {
            setPayload.createdAt = now;
        }
        const updatedOffer = await Offer.findByIdAndUpdate(offer._id, { $set: setPayload }, { new: true });
        await invalidateOffersCache();
        broadcastOfferUpdated(updatedOffer || offer);
        res.status(200).json({
            success: true,
            message: `Offer "${(updatedOffer || offer).title}" is now ${nextActive ? 'Active' : 'Inactive'}`,
            data: updatedOffer || offer
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const deleteOffer = async (req, res) => {
    try {
        const { id } = req.params;
        let deleted = null;
        if (mongoose.isValidObjectId(id)) {
            deleted = await Offer.findByIdAndDelete(id);
        }
        else if (id === 'banner' || id === 'popup' || id === 'item_discount') {
            deleted = await Offer.findOneAndDelete({ offerType: id });
        }
        if (!deleted) {
            res.status(404).json({ success: false, message: 'Offer not found' });
            return;
        }
        await invalidateOffersCache();
        broadcastOfferDeleted(String(deleted._id), deleted.offerType);
        res.status(200).json({ success: true, message: `Offer "${deleted.title}" deleted successfully` });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

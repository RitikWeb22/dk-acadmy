import mongoose from 'mongoose';
import { Offer } from '../models/Offer.js';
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
let cachedOffersData = null;
let lastOffersCacheTime = 0;
const OFFERS_CACHE_TTL = 3000; // 3s cache to ensure instant reactivity
const invalidateOffersCache = () => {
    cachedOffersData = null;
    lastOffersCacheTime = 0;
};
export const getAllOffers = async (_req, res) => {
    try {
        const now = Date.now();
        if (cachedOffersData && now - lastOffersCacheTime < OFFERS_CACHE_TTL) {
            res.status(200).json({
                success: true,
                data: cachedOffersData,
                fromCache: true
            });
            return;
        }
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
        const offers = await Offer.find().sort({ priority: 1, updatedAt: -1, createdAt: -1 }).lean().maxTimeMS(2500);
        const bannerOffer = offers.find((o) => o.offerType === 'banner') || null;
        const popupOffer = offers.find((o) => o.offerType === 'popup') || null;
        const itemOffers = offers.filter((o) => o.offerType === 'item_discount');
        const resultData = {
            all: offers.length > 0 ? offers : SEED_OFFERS,
            bannerOffer: bannerOffer ? bannerOffer : (offers.length > 0 ? null : (SEED_OFFERS.find((o) => o.offerType === 'banner') || null)),
            popupOffer: popupOffer ? popupOffer : (offers.length > 0 ? null : (SEED_OFFERS.find((o) => o.offerType === 'popup') || null)),
            itemOffers: itemOffers.length > 0 ? itemOffers : (offers.length > 0 ? [] : SEED_OFFERS.filter((o) => o.offerType === 'item_discount'))
        };
        cachedOffersData = resultData;
        lastOffersCacheTime = Date.now();
        res.status(200).json({
            success: true,
            data: resultData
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
        // Security (H-14): Explicit field allowlist prevents mass assignment
        const ALLOWED_OFFER_FIELDS = [
            'title',
            'subtitle',
            'description',
            'badge',
            'offerType',
            'discountPercent',
            'discountAmount',
            'couponCode',
            'ctaText',
            'ctaLink',
            'imageUrl',
            'backgroundColor',
            'textColor',
            'targetCourses',
            'validFrom',
            'validUntil',
            'isActive',
            'priority'
        ];
        const offerData = {};
        for (const field of ALLOWED_OFFER_FIELDS) {
            if (req.body[field] !== undefined) {
                offerData[field] = req.body[field];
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
            Object.assign(existingOffer, offerData);
            existingOffer.updatedAt = new Date();
            await existingOffer.save();
            if (offerData.offerType) {
                await Offer.deleteMany({ offerType: offerData.offerType, _id: { $ne: existingOffer._id } });
            }
            invalidateOffersCache();
            res.status(200).json({ success: true, message: 'Offer updated successfully', data: existingOffer });
            return;
        }
        const newOffer = await Offer.create(offerData);
        if (offerData.offerType) {
            await Offer.deleteMany({ offerType: offerData.offerType, _id: { $ne: newOffer._id } });
        }
        invalidateOffersCache();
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
        offer.isActive = !offer.isActive;
        offer.updatedAt = new Date();
        await offer.save();
        invalidateOffersCache();
        res.status(200).json({
            success: true,
            message: `Offer "${offer.title}" is now ${offer.isActive ? 'Active' : 'Inactive'}`,
            data: offer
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
        invalidateOffersCache();
        res.status(200).json({ success: true, message: `Offer "${deleted.title}" deleted successfully` });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

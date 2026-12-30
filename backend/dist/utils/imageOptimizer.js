/**
 * Image delivery optimization helpers (WebP conversion & responsive Cloudinary URLs).
 */
/**
 * Rewrites a Cloudinary image delivery URL to serve optimized WebP (`f_webp,q_auto:good`)
 * unless transformations are already present or the asset is not a Cloudinary image.
 */
export function toOptimizedWebpUrl(url) {
    if (!url || typeof url !== 'string')
        return '';
    if (!url.includes('res.cloudinary.com') || !url.includes('/image/upload/')) {
        return url;
    }
    // Skip PDFs or explicit attachment URLs
    if (url.toLowerCase().endsWith('.pdf') || url.includes('fl_attachment')) {
        return url;
    }
    // Avoid duplicating format/quality transforms
    if (/\/image\/upload\/[^/]*(f_webp|f_auto)/.test(url)) {
        return url;
    }
    return url.replace('/image/upload/', '/image/upload/f_webp,q_auto:good/');
}

import mongoose from 'mongoose';
import { Course } from '../models/Course.js';
import { CMSConfig } from '../models/CMS.js';
import { cacheGet, cacheSet, cacheDel, cacheDelPattern } from '../config/redis.js';
const SEO_META_PREFIX = 'seo:meta:';
const SEO_META_TTL_SECONDS = 300; // 5 minutes; actively invalidated on CMS & Course mutations
export const invalidateSeoMetaCache = async (paths) => {
    if (Array.isArray(paths) && paths.length > 0) {
        const keys = paths.map((p) => `${SEO_META_PREFIX}${p === '/' ? '/' : p.replace(/\/+$/, '')}`);
        await cacheDel(...keys);
        return;
    }
    await cacheDelPattern(`${SEO_META_PREFIX}*`);
};
const SITE_ORIGIN = 'https://dkacademyjee.com';
const DEFAULT_IMAGE = `${SITE_ORIGIN}/img/founder.jpeg`;
const STATIC_ROUTE_META = {
    '/': {
        title: "DK Academy JEE | Crack JEE with DK Sir's 20–30s Math Techniques",
        description: 'Join DK Academy JEE for concept-first IIT JEE Mathematics mentoring under DK Sir. Small batch size (max 25), 20–30s inspection shortcuts, Dwarka Sector 12 center.'
    },
    '/courses': {
        title: 'IIT JEE Courses & Batches (Online & Offline) | DK Academy JEE',
        description: 'Explore Class 8–12 & Dropper IIT-JEE Main & Advanced courses by DK Sir. Live online classes, Dwarka Sector 12 offline batches, 20–30s math shortcuts & CBT tests.'
    },
    '/offline-courses': {
        title: 'Offline Classroom Courses — Dwarka, New Delhi | DK Academy JEE',
        description: 'Small-batch (max 25 students) offline IIT-JEE classroom coaching at Dwarka Sector 12, New Delhi under DK Sir. Programs for Class 8–12 & Droppers.'
    },
    '/offline-classes': {
        title: 'Offline Classroom Coaching — Dwarka Sector 12 | DK Academy JEE',
        description: 'Join DK Sir’s offline classroom coaching in Dwarka Sector 12, New Delhi. Capped at 25 students per batch with personal homework & doubt review.'
    },
    '/online-classes': {
        title: 'Live Online IIT JEE Classes | DK Academy JEE',
        description: 'Interactive live online IIT-JEE Mathematics & PCM batches with DK Sir, recorded backups, DPPs, and NTA CBT test series.'
    },
    '/test-series': {
        title: 'All-India NTA CBT Test Series (JEE Main, Advanced & BITSAT) | DK Academy JEE',
        description: 'Practice timed NTA CBT mock tests with instant All-India percentile, accuracy analytics, and step-by-step solutions by DK Sir.'
    },
    '/test-series-8to10': {
        title: 'Foundation Test Series (Class 8–10) | DK Academy JEE',
        description: 'Practice timed foundation mock tests for Class 8, 9 & 10 with instant analytics and step-by-step solutions.'
    },
    '/free-lectures': {
        title: 'Free IIT JEE Video Lectures & Masterclasses by DK Sir | DK Academy JEE',
        description: 'Watch 760+ free IIT-JEE Mathematics video lectures, 112-video Calculus series, and 20–30s inspection shortcut masterclasses by DK Sir with zero paywall.'
    },
    '/pyq': {
        title: 'JEE Main & Advanced Previous Year Questions (PYQ Bank) | DK Academy JEE',
        description: 'Practice 20+ years of topic-classified JEE Main, JEE Advanced & BITSAT previous year questions with step-by-step solutions.'
    },
    '/dpp': {
        title: 'Daily Practice Problems (DPP) for IIT JEE | DK Academy JEE',
        description: 'Solve chapter-wise Daily Practice Problems (DPPs) in Physics, Chemistry, and Mathematics curated by DK Sir.'
    },
    '/bitsat': {
        title: 'BITSAT Preparation & Mock Tests | DK Academy JEE',
        description: 'Crack BITSAT with speed-math techniques, logical reasoning practice, and full-length CBT mock tests at DK Academy JEE.'
    },
    '/results': {
        title: 'IIT JEE Results & Hall of Fame | DK Academy JEE',
        description: 'Verified JEE Main, JEE Advanced, and BITSAT selections and top percentiles achieved under DK Sir at DK Academy JEE, Dwarka Sector 12.'
    },
    '/about': {
        title: 'About DK Academy JEE | Founded by Dharmendra Kumar (DK Sir)',
        description: 'Learn about DK Academy JEE, founded by Dharmendra Kumar (DK Sir) in Dwarka Sector 12, New Delhi. Concept-first IIT-JEE Mathematics & 20–30s shortcuts.'
    },
    '/contact': {
        title: 'Contact Admissions Desk & DK Sir Helpdesk | DK Academy IIT JEE',
        description: 'Contact DK Academy JEE admissions desk in Dwarka Sector 12, New Delhi. Call +91 93259 87875 for IIT-JEE batch counseling.'
    },
    '/privacy': {
        title: 'Privacy Policy | DK Academy JEE',
        description: 'Privacy Policy for DK Academy JEE.'
    },
    '/terms': {
        title: 'Terms & Conditions | DK Academy JEE',
        description: 'Terms and Conditions for DK Academy JEE.'
    }
};
const NOINDEX_PREFIXES = [
    '/admin',
    '/admin-login',
    '/dashboard',
    '/profile',
    '/payment',
    '/learn',
    '/live',
    '/login',
    '/signup',
    '/forgot-password',
    '/notifications'
];
function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function escapeXml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}
function toAbsoluteUrl(urlOrPath) {
    if (!urlOrPath)
        return DEFAULT_IMAGE;
    if (/^https?:\/\//i.test(urlOrPath))
        return urlOrPath;
    const clean = urlOrPath.startsWith('/') ? urlOrPath : `/${urlOrPath}`;
    return `${SITE_ORIGIN}${clean}`;
}
export async function resolveRouteMeta(reqPath) {
    const cleanPath = reqPath === '/' ? '/' : reqPath.replace(/\/+$/, '');
    const isKnownStatic = Boolean(STATIC_ROUTE_META[cleanPath]);
    const isCmsPage = cleanPath.startsWith('/p/');
    const isCoursePage = cleanPath.startsWith('/courses/');
    const isCacheablePath = isKnownStatic || isCmsPage || isCoursePage;
    const cacheKey = `${SEO_META_PREFIX}${cleanPath}`;
    if (isCacheablePath) {
        const cached = await cacheGet(cacheKey);
        if (cached) {
            return cached;
        }
    }
    const isNoindex = NOINDEX_PREFIXES.some((prefix) => cleanPath === prefix || cleanPath.startsWith(`${prefix}/`));
    let meta = {
        title: STATIC_ROUTE_META['/'].title,
        description: STATIC_ROUTE_META['/'].description,
        canonical: `${SITE_ORIGIN}${cleanPath}`,
        image: DEFAULT_IMAGE,
        type: 'website',
        robots: isNoindex ? 'noindex, nofollow' : 'index, follow',
        jsonLd: null
    };
    if (STATIC_ROUTE_META[cleanPath]) {
        meta.title = STATIC_ROUTE_META[cleanPath].title;
        meta.description = STATIC_ROUTE_META[cleanPath].description;
    }
    let matchedDynamicRecord = isKnownStatic;
    // Enrich Home / About / Custom /p/:slug from CMSConfig
    try {
        if (cleanPath === '/' || cleanPath === '/about' || isCmsPage) {
            const cmsDoc = await CMSConfig.findOne({ key: 'pages' }).lean();
            const pagesData = cmsDoc?.data || {};
            if (cleanPath === '/' && pagesData.home) {
                if (pagesData.home.metaTitle)
                    meta.title = pagesData.home.metaTitle;
                if (pagesData.home.metaDescription)
                    meta.description = pagesData.home.metaDescription;
            }
            else if (cleanPath === '/about' && pagesData.about) {
                if (pagesData.about.metaTitle)
                    meta.title = pagesData.about.metaTitle;
                if (pagesData.about.metaDescription)
                    meta.description = pagesData.about.metaDescription;
            }
            else if (isCmsPage) {
                const slugKey = cleanPath.slice(3);
                const pageCfg = Object.values(pagesData).find((p) => p?.pageId === slugKey || p?.slug === cleanPath);
                if (pageCfg) {
                    matchedDynamicRecord = true;
                    meta.title = pageCfg.metaTitle || `${pageCfg.pageTitle || slugKey} | DK Academy JEE`;
                    meta.description = pageCfg.metaDescription || pageCfg.heroSubheading || meta.description;
                }
            }
        }
        // Enrich /courses/:idOrSlug from Course model
        if (isCoursePage) {
            const identifier = decodeURIComponent(cleanPath.slice('/courses/'.length));
            if (identifier) {
                const orQuery = [{ slug: identifier.toLowerCase() }, { id: identifier }];
                if (mongoose.Types.ObjectId.isValid(identifier)) {
                    orQuery.push({ _id: identifier });
                }
                const course = await Course.findOne({ $or: orQuery })
                    .select('id slug title description thumbnail numericPrice price')
                    .lean();
                if (course) {
                    matchedDynamicRecord = true;
                    const courseSlug = course.slug || course.id || identifier;
                    meta.title = `${course.title} | DK Academy JEE`;
                    meta.description = (course.description || meta.description).slice(0, 300);
                    meta.canonical = `${SITE_ORIGIN}/courses/${courseSlug}`;
                    meta.image = toAbsoluteUrl(course.thumbnail);
                    meta.type = 'product';
                    meta.jsonLd = {
                        '@context': 'https://schema.org',
                        '@type': 'Course',
                        name: course.title,
                        description: meta.description,
                        provider: {
                            '@type': 'EducationalOrganization',
                            name: 'DK Academy JEE',
                            sameAs: SITE_ORIGIN
                        },
                        offers: {
                            '@type': 'Offer',
                            priceCurrency: 'INR',
                            price: typeof course.numericPrice === 'number'
                                ? course.numericPrice
                                : parseInt(String(course.price || '0').replace(/\D/g, '') || '0', 10),
                            availability: 'https://schema.org/InStock',
                            url: meta.canonical
                        }
                    };
                }
            }
        }
    }
    catch {
        // Non-fatal fallback to static route metadata
    }
    // Only persist recognized/existing routes to avoid unbounded Redis key pollution on random 404 probes
    if (matchedDynamicRecord) {
        await cacheSet(cacheKey, meta, SEO_META_TTL_SECONDS);
    }
    return meta;
}
export function injectMetaIntoHtml(baseHtml, meta) {
    const safeTitle = escapeHtml(meta.title);
    const safeDesc = escapeHtml(meta.description);
    const safeCanonical = escapeHtml(meta.canonical);
    const safeImage = escapeHtml(meta.image);
    const safeRobots = escapeHtml(meta.robots);
    let html = baseHtml
        .replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`)
        .replace(/<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i, `<meta name="robots" content="${safeRobots}" />`)
        .replace(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${safeDesc}" />`)
        .replace(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${safeCanonical}" />`)
        .replace(/<meta\s+property="og:type"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:type" content="${meta.type}" />`)
        .replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${safeCanonical}" />`)
        .replace(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${safeTitle}" />`)
        .replace(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${safeDesc}" />`)
        .replace(/<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image" content="${safeImage}" />`)
        .replace(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${safeTitle}" />`)
        .replace(/<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${safeDesc}" />`)
        .replace(/<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:image" content="${safeImage}" />`);
    if (meta.jsonLd) {
        // Escape <, >, & and line separators to prevent </script> breakout XSS inside JSON-LD
        const safeJsonLd = JSON.stringify(meta.jsonLd)
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
        const ldTag = `<script id="dk-ssr-jsonld" type="application/ld+json">${safeJsonLd}</script>`;
        html = html.replace('</head>', `  ${ldTag}\n  </head>`);
    }
    return html;
}
export async function generateDynamicSitemapXml() {
    const cacheKey = 'seo:sitemap:xml';
    const cached = await cacheGet(cacheKey);
    if (typeof cached === 'string' && cached.includes('<urlset')) {
        return cached;
    }
    const urls = [
        { loc: `${SITE_ORIGIN}/`, changefreq: 'daily', priority: '1.0' },
        { loc: `${SITE_ORIGIN}/courses`, changefreq: 'weekly', priority: '0.9' },
        { loc: `${SITE_ORIGIN}/offline-courses`, changefreq: 'weekly', priority: '0.9' },
        { loc: `${SITE_ORIGIN}/offline-classes`, changefreq: 'weekly', priority: '0.85' },
        { loc: `${SITE_ORIGIN}/online-classes`, changefreq: 'weekly', priority: '0.85' },
        { loc: `${SITE_ORIGIN}/test-series`, changefreq: 'weekly', priority: '0.9' },
        { loc: `${SITE_ORIGIN}/free-lectures`, changefreq: 'weekly', priority: '0.9' },
        { loc: `${SITE_ORIGIN}/pyq`, changefreq: 'weekly', priority: '0.85' },
        { loc: `${SITE_ORIGIN}/dpp`, changefreq: 'weekly', priority: '0.85' },
        { loc: `${SITE_ORIGIN}/bitsat`, changefreq: 'monthly', priority: '0.8' },
        { loc: `${SITE_ORIGIN}/results`, changefreq: 'monthly', priority: '0.85' },
        { loc: `${SITE_ORIGIN}/about`, changefreq: 'monthly', priority: '0.75' },
        { loc: `${SITE_ORIGIN}/contact`, changefreq: 'monthly', priority: '0.75' },
        { loc: `${SITE_ORIGIN}/privacy`, changefreq: 'yearly', priority: '0.3' },
        { loc: `${SITE_ORIGIN}/terms`, changefreq: 'yearly', priority: '0.3' }
    ];
    try {
        const publishedCourses = await Course.find({
            isPublished: { $ne: false },
            status: { $nin: ['draft', 'archived', 'Draft', 'Archived'] }
        })
            .select('slug id updatedAt')
            .lean();
        for (const c of publishedCourses) {
            const slugOrId = c.slug || c.id || c._id;
            if (!slugOrId)
                continue;
            urls.push({
                loc: `${SITE_ORIGIN}/courses/${encodeURIComponent(String(slugOrId))}`,
                changefreq: 'weekly',
                priority: '0.85',
                lastmod: c.updatedAt ? new Date(c.updatedAt).toISOString().split('T')[0] : undefined
            });
        }
        const cmsPages = await CMSConfig.findOne({ key: 'pages_list' }).lean();
        if (Array.isArray(cmsPages?.data)) {
            for (const p of cmsPages.data) {
                if (p?.slug && String(p.slug).startsWith('/p/')) {
                    urls.push({
                        loc: `${SITE_ORIGIN}${p.slug}`,
                        changefreq: 'weekly',
                        priority: '0.75'
                    });
                }
            }
        }
    }
    catch {
        // Fallback to static URLs if DB query fails
    }
    const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ...urls.map((u) => {
            const lastmodTag = u.lastmod ? `\n    <lastmod>${escapeXml(u.lastmod)}</lastmod>` : '';
            return `  <url>\n    <loc>${escapeXml(u.loc)}</loc>${lastmodTag}\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`;
        }),
        '</urlset>'
    ].join('\n');
    await cacheSet(cacheKey, xml, 600);
    return xml;
}

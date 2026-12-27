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
const KNOWN_ROUTE_PREFIXES = [
    '/admin',
    '/teacher',
    '/faculty',
    '/staff',
    '/portal',
    '/counselor',
    '/learn',
    '/lms',
    '/courses/',
    '/payment/',
    '/checkout/',
    '/p/',
    '/pages/'
];
const KNOWN_EXACT_ROUTES = new Set([
    '/',
    '/courses',
    '/online-classes',
    '/online',
    '/dashboard',
    '/free-lectures',
    '/pyq',
    '/dpp',
    '/test-series',
    '/test-series-11to12',
    '/test-series-8to10',
    '/results',
    '/result',
    '/bitsat',
    '/payment',
    '/checkout',
    '/classroom',
    '/offline-classes',
    '/offline-courses',
    '/live-classroom',
    '/about',
    '/login',
    '/signup',
    '/register',
    '/forgot-password',
    '/profile',
    '/settings',
    '/notifications',
    '/coming-soon',
    '/contact',
    '/privacy',
    '/refund',
    '/refunds',
    '/refund-policy',
    '/cancellation',
    '/shipping',
    '/terms',
    '/terms-and-conditions'
]);
const SOCIAL_PROFILES = [
    'https://www.linkedin.com/in/dharmendra-kumar-67735a55/',
    'https://www.instagram.com/dk.academy.delhi/'
];
const ORG_PHONE = '+91-9325987875';
const ORG_PHONE_DISPLAY = '+91 93259 87875';
const ORG_EMAIL = 'info@dkacademyjee.com';
const ROUTE_H1_MAP = {
    '/': 'DK Academy JEE — IIT-JEE Coaching by DK Sir',
    '/courses': 'IIT-JEE Courses & Batches (Online & Offline)',
    '/offline-courses': 'Offline Classroom Courses — Dwarka Sector 12',
    '/offline-classes': 'Offline Classroom Coaching — Dwarka Sector 12',
    '/online-classes': 'Live Online IIT-JEE Classes',
    '/test-series': 'All-India NTA CBT Test Series',
    '/test-series-11to12': 'JEE Main & Advanced Test Series (Class 11–12)',
    '/test-series-8to10': 'Foundation Test Series (Class 8–10)',
    '/free-lectures': 'Free IIT-JEE Video Lectures by DK Sir',
    '/pyq': 'JEE Main & Advanced Previous Year Questions (PYQ Bank)',
    '/dpp': 'Daily Practice Problems (DPP) for IIT-JEE',
    '/bitsat': 'BITSAT Preparation & Speed-Math Mock Tests',
    '/results': 'IIT-JEE Results & Hall of Fame',
    '/about': 'About DK Academy JEE & Dharmendra Kumar (DK Sir)',
    '/contact': 'Contact Admissions Desk — DK Academy JEE',
    '/privacy': 'Privacy, Refunds & Shipping Policy',
    '/terms': 'Terms & Conditions'
};
function buildBaseJsonLdGraph(meta) {
    const orgId = `${SITE_ORIGIN}/#organization`;
    const siteId = `${SITE_ORIGIN}/#website`;
    const graph = [
        {
            '@type': ['EducationalOrganization', 'LocalBusiness'],
            '@id': orgId,
            name: 'DK Academy JEE',
            url: SITE_ORIGIN,
            logo: `${SITE_ORIGIN}/favicon.png`,
            image: meta.image,
            description: 'Concept-first IIT-JEE Main, JEE Advanced, and BITSAT coaching founded by Dharmendra Kumar (DK Sir) in Dwarka Sector 12, New Delhi. Small offline batches (15-20 students max).',
            founder: {
                '@type': 'Person',
                name: 'Dharmendra Kumar (DK Sir)',
                sameAs: ['https://www.linkedin.com/in/dharmendra-kumar-67735a55/']
            },
            telephone: ORG_PHONE,
            email: ORG_EMAIL,
            address: {
                '@type': 'PostalAddress',
                streetAddress: 'Dwarka Sector 12',
                addressLocality: 'New Delhi',
                addressRegion: 'DL',
                postalCode: '110075',
                addressCountry: 'IN'
            },
            contactPoint: {
                '@type': 'ContactPoint',
                telephone: ORG_PHONE,
                email: ORG_EMAIL,
                contactType: 'admissions',
                areaServed: 'IN',
                availableLanguage: ['English', 'Hindi']
            },
            priceRange: '₹₹',
            sameAs: SOCIAL_PROFILES
        },
        {
            '@type': 'WebSite',
            '@id': siteId,
            url: SITE_ORIGIN,
            name: 'DK Academy JEE',
            publisher: { '@id': orgId },
            potentialAction: {
                '@type': 'SearchAction',
                target: `${SITE_ORIGIN}/courses?q={search_term_string}`,
                'query-input': 'required name=search_term_string'
            }
        },
        {
            '@type': 'WebPage',
            '@id': `${meta.canonical}#webpage`,
            url: meta.canonical,
            name: meta.title,
            description: meta.description,
            isPartOf: { '@id': siteId },
            about: { '@id': orgId }
        }
    ];
    if (Array.isArray(meta.extraNodes) && meta.extraNodes.length > 0) {
        graph.push(...meta.extraNodes);
    }
    return {
        '@context': 'https://schema.org',
        '@graph': graph
    };
}
function buildSsrBodySnapshot(meta) {
    const safeH1 = escapeHtml(meta.h1);
    const safeDesc = escapeHtml(meta.description);
    return `<main>
      <header>
        <img src="/img/logo-transparent.png" alt="DK Academy JEE Logo" width="56" height="56" />
        <h1>${safeH1}</h1>
        <p>${safeDesc}</p>
        <nav aria-label="Site navigation">
          <a href="/">Home</a> |
          <a href="/courses">Courses</a> |
          <a href="/offline-courses">Offline Courses</a> |
          <a href="/online-classes">Online Classes</a> |
          <a href="/test-series">Test Series</a> |
          <a href="/pyq">PYQ Bank</a> |
          <a href="/dpp">DPP</a> |
          <a href="/free-lectures">Free Lectures</a> |
          <a href="/bitsat">BITSAT</a> |
          <a href="/results">Results</a> |
          <a href="/about">About Us</a> |
          <a href="/contact">Contact</a>
        </nav>
      </header>

      <section aria-label="Academic programs">
        <h2>Academic Programs &amp; IIT-JEE Batches</h2>
        <p>DK Academy JEE offers structured classroom and live online programs designed for Class 8–10 Foundation, Class 11, Class 12, and Dropper students preparing for JEE Main, JEE Advanced, and BITSAT.</p>
        <article>
          <h3>JEE Main &amp; Advanced 2-Year Ultimate Batch (Class 11)</h3>
          <p>Complete two-year concept-first curriculum covering Physics, Chemistry, and Mathematics with daily practice problems, weekly NTA CBT mock tests, and personalized doubt solving by DK Sir.</p>
        </article>
        <article>
          <h3>JEE Main &amp; Advanced 1-Year Target Batch (Class 12 &amp; Droppers)</h3>
          <p>Intensive rank-booster program combining core syllabus mastery, 10+ years previous year question analysis, and 20–30 second inspection techniques for faster exam solving.</p>
        </article>
        <article>
          <h3>BITSAT Speed &amp; Accuracy Program</h3>
          <p>Dedicated mock tests, logical reasoning drills, and high-speed calculation strategies aligned with the official BITSAT computer-based pattern.</p>
        </article>
      </section>

      <section aria-label="Faculty and mentorship">
        <h2>Concept-First Mentorship by Dharmendra Kumar (DK Sir)</h2>
        <img src="/img/founder.jpeg" alt="Dharmendra Kumar (DK Sir), Founder of DK Academy JEE" width="320" height="320" />
        <img src="/img/dk-sir-real.jpg" alt="DK Sir teaching IIT-JEE Mathematics shortcuts" width="320" height="240" />
        <p>Founded by Dharmendra Kumar (DK Sir), DK Academy JEE focuses on building mathematical intuition instead of rote memorization. Students learn how to eliminate options, inspect symmetry, and solve complex JEE Main and Advanced problems accurately under exam pressure.</p>
        <h3>Core Teaching Principles</h3>
        <ul>
          <li>Small offline classroom batches (15–20 students max) at Dwarka Sector 12, New Delhi</li>
          <li>High-speed 20–30 second inspection shortcuts for Calculus, Algebra, and Coordinate Geometry</li>
          <li>Daily Practice Problems (DPPs) with detailed step-by-step solutions and video explanations</li>
          <li>Structured student classroom with progress tracking, live batch leaderboard, and verified completion certificates</li>
        </ul>
      </section>

      <section aria-label="Free learning resources">
        <h2>Free IIT-JEE Study Resources &amp; NTA CBT Practice</h2>
        <article>
          <h3>Free Video Lectures</h3>
          <p>Explore topic-wise Mathematics masterclasses covering Differential Calculus, Integral Calculus, Coordinate Geometry, Matrices, Determinants, and Probability taught by DK Sir.</p>
        </article>
        <article>
          <h3>PYQ Bank &amp; Chapter-Wise DPP Sheets</h3>
          <p>Practice authentic JEE Main, JEE Advanced, and BITSAT previous year questions organized by chapter, shift, and difficulty level with instant answer keys and analysis.</p>
        </article>
        <article>
          <h3>All-India NTA CBT Test Series</h3>
          <p>Simulate the real exam interface with full-length and part-syllabus computer-based mock tests, accuracy metrics, time-per-question tracking, and comparative percentile reports.</p>
        </article>
      </section>

      <section aria-label="Results and achievements">
        <h2>Verified Student Results &amp; Hall of Fame</h2>
        <img src="/img/dk-results-banner.jpeg" alt="DK Academy JEE student results and selections banner" width="640" height="320" />
        <p>Every year students trained at our Dwarka Sector 12 center and online batches secure top percentiles in JEE Main, JEE Advanced, and BITSAT across India.</p>
      </section>

      <section aria-label="Frequently asked questions">
        <h2>Frequently Asked Questions</h2>
        <article>
          <h3>Where is the DK Academy JEE offline center located?</h3>
          <p>Our offline classroom center is located at Manish Chamber, Office 55 &amp; 56, Plot No. 7, LSC, Sector 12, Dwarka, New Delhi – 110078, near Bal Bharati International School and Bal Bhavan International School.</p>
        </article>
        <article>
          <h3>Are online classes and recorded lectures available for students outside Delhi?</h3>
          <p>Yes. Students across India can join live interactive online batches, access recorded HD lectures, attempt NTA CBT tests, download DPPs, and earn verified course completion certificates through the DK Academy Classroom.</p>
        </article>
        <article>
          <h3>How can parents or students verify a certificate issued by DK Academy JEE?</h3>
          <p>Every course completion certificate carries a unique Certificate ID stored in our database and can be publicly verified at <a href="/verify">dkacademyjee.com/verify</a>.</p>
        </article>
      </section>

      <footer>
        <h2>Admissions &amp; Contact Information</h2>
        <p>Phone: <a href="tel:${ORG_PHONE}">${ORG_PHONE_DISPLAY}</a> | Email: <a href="mailto:${ORG_EMAIL}">${ORG_EMAIL}</a> | Address: Dwarka Sector 12, New Delhi – 110078, India</p>
        <p><a href="/about">About</a> | <a href="/contact">Contact</a> | <a href="/verify">Verify Certificate</a> | <a href="/privacy">Privacy Policy</a> | <a href="/terms">Terms &amp; Conditions</a> | <a href="${SOCIAL_PROFILES[0]}" rel="noopener noreferrer">LinkedIn</a> | <a href="${SOCIAL_PROFILES[1]}" rel="noopener noreferrer">Instagram</a></p>
      </footer>
    </main>`;
}
export function buildMarkdownForRoute(meta) {
    return [
        `# ${meta.h1}`,
        '',
        `> ${meta.description}`,
        '',
        `- URL: ${meta.canonical}`,
        `- Organization: DK Academy JEE`,
        `- Founder: Dharmendra Kumar (DK Sir)`,
        `- Offline Center: Dwarka Sector 12, New Delhi, India (15-20 students max per batch)`,
        `- Phone: ${ORG_PHONE_DISPLAY}`,
        `- Email: ${ORG_EMAIL}`,
        '',
        '## Key Pages',
        `- [Home](${SITE_ORIGIN}/)`,
        `- [Courses](${SITE_ORIGIN}/courses)`,
        `- [Offline Courses](${SITE_ORIGIN}/offline-courses)`,
        `- [Online Classes](${SITE_ORIGIN}/online-classes)`,
        `- [Test Series](${SITE_ORIGIN}/test-series)`,
        `- [PYQ Bank](${SITE_ORIGIN}/pyq)`,
        `- [DPP Sheets](${SITE_ORIGIN}/dpp)`,
        `- [Free Lectures](${SITE_ORIGIN}/free-lectures)`,
        `- [Results](${SITE_ORIGIN}/results)`,
        `- [About](${SITE_ORIGIN}/about)`,
        `- [Contact](${SITE_ORIGIN}/contact)`,
        `- [Privacy Policy](${SITE_ORIGIN}/privacy)`,
        `- [Terms & Conditions](${SITE_ORIGIN}/terms)`,
        '',
        '## Profiles',
        `- [LinkedIn](${SOCIAL_PROFILES[0]})`,
        `- [Instagram](${SOCIAL_PROFILES[1]})`,
        '',
        '## Machine-Readable Resources',
        `- [llms.txt](${SITE_ORIGIN}/llms.txt)`,
        `- [Sitemap](${SITE_ORIGIN}/sitemap.xml)`,
        `- [MCP Server Card](${SITE_ORIGIN}/.well-known/mcp/server-card.json)`,
        ''
    ].join('\n');
}
export function buildLlmsTxt() {
    return [
        '# DK Academy JEE',
        '',
        '> Concept-first IIT-JEE Main, JEE Advanced, and BITSAT coaching founded by Dharmendra Kumar (DK Sir) in Dwarka Sector 12, New Delhi. Small offline batches (15-20 students max), 20-30s inspection math shortcuts, free video lectures, PYQs, DPPs, and NTA CBT test series.',
        '',
        '## Core Pages',
        `- [Home](${SITE_ORIGIN}/): Overview of DK Academy JEE, batch options, and resources.`,
        `- [Courses](${SITE_ORIGIN}/courses): Class 8-12 & Dropper IIT-JEE Main & Advanced online and offline courses.`,
        `- [Offline Courses](${SITE_ORIGIN}/offline-courses): Small-batch offline classroom coaching in Dwarka Sector 12, New Delhi.`,
        `- [Online Classes](${SITE_ORIGIN}/online-classes): Live interactive online IIT-JEE classes with recorded backups.`,
        `- [Test Series](${SITE_ORIGIN}/test-series): All-India NTA CBT mock tests with instant analytics and solutions.`,
        `- [Free Lectures](${SITE_ORIGIN}/free-lectures): 760+ free IIT-JEE Mathematics video lectures and masterclasses.`,
        `- [PYQ Bank](${SITE_ORIGIN}/pyq): Topic-classified JEE Main, Advanced & BITSAT previous year questions.`,
        `- [DPP Sheets](${SITE_ORIGIN}/dpp): Chapter-wise Daily Practice Problems in Physics, Chemistry, and Mathematics.`,
        `- [BITSAT Preparation](${SITE_ORIGIN}/bitsat): BITSAT speed-math drills and full-length mock tests.`,
        `- [Results](${SITE_ORIGIN}/results): Verified student selections and percentiles under DK Sir.`,
        '',
        '## Trust & Legal',
        `- [About DK Academy JEE](${SITE_ORIGIN}/about): Founder Dharmendra Kumar (DK Sir), teaching philosophy, and credentials.`,
        `- [Contact Admissions](${SITE_ORIGIN}/contact): Phone ${ORG_PHONE_DISPLAY}, email ${ORG_EMAIL}, Dwarka Sector 12, New Delhi.`,
        `- [Privacy Policy](${SITE_ORIGIN}/privacy): Data privacy, refunds, and shipping policy.`,
        `- [Terms & Conditions](${SITE_ORIGIN}/terms): Terms of use for courses, mock tests, and platform services.`,
        '',
        '## Machine-Readable Resources',
        `- [Sitemap](${SITE_ORIGIN}/sitemap.xml): XML sitemap with lastmod dates for all public pages and courses.`,
        `- [MCP Server Card](${SITE_ORIGIN}/.well-known/mcp/server-card.json): SEP-1649 MCP discovery card.`,
        ''
    ].join('\n');
}
export function buildMcpServerCard() {
    return {
        name: 'dk-academy-jee',
        version: '1.0.0',
        description: 'Official discovery card for DK Academy JEE courses, NTA CBT test series, PYQs, DPPs, and admissions contact details.',
        protocolVersion: '2025-03-26',
        endpoint: `${SITE_ORIGIN}/api/v1`,
        documentation: `${SITE_ORIGIN}/llms.txt`,
        contact: {
            phone: ORG_PHONE,
            email: ORG_EMAIL,
            address: 'Dwarka Sector 12, New Delhi, India'
        },
        capabilities: {
            tools: ['search_courses', 'list_test_series', 'get_contact_info'],
            resources: [
                `${SITE_ORIGIN}/llms.txt`,
                `${SITE_ORIGIN}/sitemap.xml`,
                `${SITE_ORIGIN}/api/v1/courses`,
                `${SITE_ORIGIN}/api/v1/test-series`,
                `${SITE_ORIGIN}/api/v1/dpp-pyq`
            ],
            markdownNegotiation: true
        }
    };
}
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
    const isKnownExactOrPrefix = isKnownStatic ||
        KNOWN_EXACT_ROUTES.has(cleanPath) ||
        KNOWN_ROUTE_PREFIXES.some((prefix) => prefix.endsWith('/')
            ? cleanPath.startsWith(prefix)
            : cleanPath === prefix || cleanPath.startsWith(`${prefix}/`));
    let meta = {
        title: isKnownExactOrPrefix ? STATIC_ROUTE_META['/'].title : 'Page Not Found | DK Academy JEE',
        description: STATIC_ROUTE_META['/'].description,
        canonical: `${SITE_ORIGIN}${cleanPath}`,
        image: DEFAULT_IMAGE,
        type: 'website',
        robots: isNoindex || !isKnownExactOrPrefix ? 'noindex, nofollow' : 'index, follow',
        h1: ROUTE_H1_MAP[cleanPath] || (isKnownExactOrPrefix ? 'DK Academy JEE — IIT-JEE Coaching by DK Sir' : '404 — Page Not Found'),
        isKnownRoute: isKnownExactOrPrefix && !isCmsPage && !isCoursePage,
        jsonLd: null
    };
    if (STATIC_ROUTE_META[cleanPath]) {
        meta.title = STATIC_ROUTE_META[cleanPath].title;
        meta.description = STATIC_ROUTE_META[cleanPath].description;
        meta.isKnownRoute = true;
    }
    let matchedDynamicRecord = isKnownStatic;
    let extraJsonLdNodes = [];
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
                    meta.isKnownRoute = true;
                    meta.title = pageCfg.metaTitle || `${pageCfg.pageTitle || slugKey} | DK Academy JEE`;
                    meta.h1 = pageCfg.pageTitle || slugKey;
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
                    meta.isKnownRoute = true;
                    const courseSlug = course.slug || course.id || identifier;
                    meta.title = `${course.title} | DK Academy JEE`;
                    meta.h1 = course.title;
                    meta.description = (course.description || meta.description).slice(0, 300);
                    meta.canonical = `${SITE_ORIGIN}/courses/${courseSlug}`;
                    meta.image = toAbsoluteUrl(course.thumbnail);
                    meta.type = 'product';
                    extraJsonLdNodes.push({
                        '@type': 'Course',
                        name: course.title,
                        description: meta.description,
                        provider: {
                            '@id': `${SITE_ORIGIN}/#organization`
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
                    });
                }
            }
        }
    }
    catch {
        // Non-fatal fallback to static route metadata
    }
    meta.jsonLd = buildBaseJsonLdGraph({
        title: meta.title,
        description: meta.description,
        canonical: meta.canonical,
        image: meta.image,
        extraNodes: extraJsonLdNodes
    });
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
    const ldSource = meta.jsonLd ||
        buildBaseJsonLdGraph({
            title: meta.title,
            description: meta.description,
            canonical: meta.canonical,
            image: meta.image
        });
    // Escape <, >, & and line separators to prevent </script> breakout XSS inside JSON-LD
    const safeJsonLd = JSON.stringify(ldSource)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    const ldTag = `<script id="dk-ssr-jsonld" type="application/ld+json">${safeJsonLd}</script>`;
    html = html.replace('</head>', `  ${ldTag}\n  </head>`);
    const ssrSnapshot = buildSsrBodySnapshot(meta);
    html = html.replace(/<div id="root">[\s\S]*?<\/div>/i, `<div id="root">${ssrSnapshot}</div>`);
    return html;
}
export async function generateDynamicSitemapXml() {
    const cacheKey = 'seo:sitemap:xml';
    const cached = await cacheGet(cacheKey);
    if (typeof cached === 'string' && cached.includes('<urlset')) {
        return cached;
    }
    const today = new Date().toISOString().split('T')[0];
    const urls = [
        { loc: `${SITE_ORIGIN}/`, changefreq: 'daily', priority: '1.0', lastmod: today },
        { loc: `${SITE_ORIGIN}/courses`, changefreq: 'weekly', priority: '0.9', lastmod: today },
        { loc: `${SITE_ORIGIN}/offline-courses`, changefreq: 'weekly', priority: '0.9', lastmod: today },
        { loc: `${SITE_ORIGIN}/offline-classes`, changefreq: 'weekly', priority: '0.85', lastmod: today },
        { loc: `${SITE_ORIGIN}/online-classes`, changefreq: 'weekly', priority: '0.85', lastmod: today },
        { loc: `${SITE_ORIGIN}/test-series`, changefreq: 'weekly', priority: '0.9', lastmod: today },
        { loc: `${SITE_ORIGIN}/free-lectures`, changefreq: 'weekly', priority: '0.9', lastmod: today },
        { loc: `${SITE_ORIGIN}/pyq`, changefreq: 'weekly', priority: '0.85', lastmod: today },
        { loc: `${SITE_ORIGIN}/dpp`, changefreq: 'weekly', priority: '0.85', lastmod: today },
        { loc: `${SITE_ORIGIN}/bitsat`, changefreq: 'monthly', priority: '0.8', lastmod: today },
        { loc: `${SITE_ORIGIN}/results`, changefreq: 'monthly', priority: '0.85', lastmod: today },
        { loc: `${SITE_ORIGIN}/about`, changefreq: 'monthly', priority: '0.75', lastmod: today },
        { loc: `${SITE_ORIGIN}/contact`, changefreq: 'monthly', priority: '0.75', lastmod: today },
        { loc: `${SITE_ORIGIN}/privacy`, changefreq: 'yearly', priority: '0.3', lastmod: today },
        { loc: `${SITE_ORIGIN}/terms`, changefreq: 'yearly', priority: '0.3', lastmod: today }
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
                lastmod: c.updatedAt ? new Date(c.updatedAt).toISOString().split('T')[0] : today
            });
        }
        const cmsPages = await CMSConfig.findOne({ key: 'pages_list' }).lean();
        if (Array.isArray(cmsPages?.data)) {
            for (const p of cmsPages.data) {
                if (p?.slug && String(p.slug).startsWith('/p/')) {
                    urls.push({
                        loc: `${SITE_ORIGIN}${p.slug}`,
                        changefreq: 'weekly',
                        priority: '0.75',
                        lastmod: p.updatedAt ? new Date(p.updatedAt).toISOString().split('T')[0] : today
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

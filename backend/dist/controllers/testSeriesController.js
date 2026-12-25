import crypto from 'crypto';
import mongoose from 'mongoose';
import { TestSeries } from '../models/TestSeries.js';
import { TestSubmission } from '../models/TestSubmission.js';
import { Order } from '../models/Order.js';
import { User } from '../models/User.js';
import { CMSConfig } from '../models/CMS.js';
import { PART_TESTS_DATA } from '../data/partTestsData.js';
import { normalizeCanonicalMath, normalizeOptionMath } from '../services/mathImport/index.js';
import { broadcastTestSeriesCreated, broadcastTestSeriesUpdated, broadcastTestSeriesDeleted } from '../sockets/socket.js';
import { escapeRegex, getPagination } from '../utils/sanitize.js';
import { withDistributedLock } from '../utils/distributedLock.js';
import { cacheDelPattern, cacheCoalescedFetch } from '../config/redis.js';
import { invalidateAnalyticsCache } from './analyticsController.js';
import { logger } from '../config/logger.js';
// Default starter dataset if DB is empty
const BASE_SEED_TEST_SERIES = [
    {
        id: 'test-ja-coord-geom-01',
        title: 'JEE Advanced Specialist: Coordinate Geometry & Vectors',
        subtitle: 'Focused practice on conic sections, straight lines, circles, planes, and 3D geometry.',
        slug: 'jee-advanced-specialist-coordinate-geometry-vectors',
        badgeCode: 'JEE ADVANCED',
        examType: 'JEE Advanced',
        format: 'Chapter Test',
        difficulty: 'Hard',
        durationMinutes: 90,
        totalQuestions: 4,
        totalMarks: 16,
        subjects: ['Mathematics'],
        markingScheme: { correct: 4, incorrect: 1, unattempted: 0 },
        instructions: [
            'Advanced section dedicated exclusively to JEE Mathematics high-weightage geometry domains.',
            'Marking Scheme: +4 marks for correct choice, -1 mark penalty for incorrect choice.',
            'Review your working equations carefully before locking answers.'
        ],
        questions: [
            {
                id: 'ja-cg-q1',
                questionNumber: 1,
                subject: 'Mathematics',
                chapter: '3D Geometry',
                statement: 'The distance of the point P(1, -2, 3) from the plane x - y + z = 5 measured parallel to the line (x/2) = (y/3) = (z/-6) is:',
                options: [
                    { id: 'A', text: '1 unit' },
                    { id: 'B', text: '7 units' },
                    { id: 'C', text: '3 units' },
                    { id: 'D', text: '5 units' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Line through (x₁, y₁, z₁) along vector <a, b, c>: (x - x₁)/a = (y - y₁)/b = (z - z₁)/c = λ',
                explanation: 'Any point on the line passing through P(1, -2, 3) parallel to the given line has coordinates Q(1 + 2λ, -2 + 3λ, 3 - 6λ). Since Q lies on the plane x - y + z = 5, substituting gives: (1 + 2λ) - (-2 + 3λ) + (3 - 6λ) = 5 ⇒ 6 - 7λ = 5 ⇒ 7λ = 1 ⇒ λ = 1/7. The distance PQ = |λ| √(2² + 3² + (-6)²) = (1/7) √(4 + 9 + 36) = (1/7) × 7 = 1 unit.',
                shortcutTrick: 'DK Sir Inspection Trick: Distance = |Plane(P)| / |a·l + b·m + c·n| × √(l²+m²+n²) = 1 unit in 15 seconds!',
                videoSolutionUrl: 'https://dkacademy.in/lms/lectures/3d-geometry-parallel-distance'
            },
            {
                id: 'ja-cg-q2',
                questionNumber: 2,
                subject: 'Mathematics',
                chapter: 'Vectors & Triple Products',
                statement: 'Let a⃗, b⃗, and c⃗ be three non-coplanar unit vectors such that the angle between every pair of them is π/3. If a⃗ × b⃗ + b⃗ × c⃗ = p a⃗ + q b⃗ + r c⃗, where p, q, r are real scalars, then the value of (p² + 2q² + r²) is:',
                options: [
                    { id: 'A', text: '3 / 4' },
                    { id: 'B', text: '1' },
                    { id: 'C', text: '2' },
                    { id: 'D', text: '4' }
                ],
                correctAnswer: 'C',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Vector triple product & scalar projection across non-coplanar basis',
                explanation: 'Taking dot products with a⃗, b⃗, and c⃗ across the non-coplanar basis yields p = -1, q = 0, r = 1. Hence p² + 2q² + r² = 2.',
                shortcutTrick: 'Skew symmetry over b⃗ gives q = 0 immediately! By symmetry |p| = |r| = 1, so p² + r² = 2.',
                videoSolutionUrl: 'https://dkacademy.in/lms/lectures/vectors-coplanar-basis'
            },
            {
                id: 'ja-cg-q3',
                questionNumber: 3,
                subject: 'Mathematics',
                chapter: 'Conic Sections',
                statement: 'The locus of the point of intersection of perpendicular tangents to the parabola y² = 4ax and the ellipse x²/a² + y²/b² = 1 is given by:',
                options: [
                    { id: 'A', text: 'x = -a' },
                    { id: 'B', text: 'x² + y² = a² + b²' },
                    { id: 'C', text: 'Director circle of the respective conic curves' },
                    { id: 'D', text: 'y² - 4ax = x² + y² - a² - b²' }
                ],
                correctAnswer: 'B',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Director circle of ellipse x² + y² = a² + b²; directrix of parabola x = -a',
                explanation: 'For perpendicular tangents to an ellipse, the locus is the director circle x² + y² = a² + b².',
                shortcutTrick: 'Standard analytical geometry property directly yields x² + y² = a² + b².',
                videoSolutionUrl: 'https://dkacademy.in/lms/lectures/conics-director-circle'
            },
            {
                id: 'ja-cg-q4',
                questionNumber: 4,
                subject: 'Mathematics',
                chapter: 'Circles & Orthogonal Systems',
                statement: 'The equation of the circle passing through the points of intersection of the circles x² + y² - 6x = 0 and x² + y² - 4y = 0, and having its center on the line 2x - 5y + 1 = 0, is:',
                options: [
                    { id: 'A', text: 'x² + y² - 2x - 4y = 0' },
                    { id: 'B', text: 'x² + y² - 4x - 6y = 0' },
                    { id: 'C', text: '7(x² + y²) - 18x - 28y = 0' },
                    { id: 'D', text: 'x² + y² + 2x - 3y = 0' }
                ],
                correctAnswer: 'C',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Family of circles: S₁ + λ(3x - 2y) = 0',
                explanation: 'The common chord is 3x - 2y = 0. Circle family has center (-(3λ - 6)/2, λ). Substituting into 2x - 5y + 1 = 0 yields λ = 7/8. This gives 7(x² + y²) - 18x - 28y = 0.',
                shortcutTrick: 'Find radical axis S₁ - S₂ = 0 and substitute center directly into the line equation to solve λ in 20 seconds.',
                videoSolutionUrl: 'https://dkacademy.in/lms/lectures/circles-radical-axis'
            }
        ],
        targetBatches: ['Ultimate 2-Year Live Classroom'],
        batch: 'Ultimate 2-Year Live Classroom',
        status: 'Published',
        attemptsCount: 342,
        totalTests: 4,
        testsBreakdown: { published: 4, draft: 0, scheduled: 0 }
    },
    {
        id: 'ts_jee_2026_01',
        title: 'JEE Main 2026 Full Syllabus Series',
        subtitle: 'NTA Exam Simulation with All-India Rank Predictor',
        slug: 'jee-main-2026-full-syllabus',
        badgeCode: 'JEE MAIN',
        examType: 'JEE Main',
        format: 'Full Mock',
        difficulty: 'Medium',
        durationMinutes: 180,
        totalQuestions: 75,
        totalMarks: 300,
        subjects: ['Physics', 'Chemistry', 'Mathematics'],
        targetBatches: ['Ultimate 2-Year Live Classroom'],
        batch: 'Ultimate 2-Year Live Classroom',
        status: 'Published',
        attemptsCount: 312,
        totalTests: 8,
        testsBreakdown: { published: 6, draft: 1, scheduled: 1 }
    },
    {
        id: 'ts_jee_adv_02',
        title: 'JEE Advanced Rank Accelerator (Paper 1 & 2)',
        subtitle: 'Multi-correct, paragraph and numerical questions with IIT-JEE pedagogy',
        slug: 'jee-advanced-rank-accelerator',
        badgeCode: 'JEE ADVANCED',
        examType: 'JEE Advanced',
        format: 'Full Mock',
        difficulty: 'Hard',
        durationMinutes: 180,
        totalQuestions: 54,
        totalMarks: 180,
        subjects: ['Physics', 'Chemistry', 'Mathematics'],
        targetBatches: ['Ultimate 2-Year Live Classroom'],
        batch: 'Ultimate 2-Year Live Classroom',
        status: 'Published',
        attemptsCount: 224,
        totalTests: 6,
        testsBreakdown: { published: 5, draft: 1, scheduled: 0 }
    },
    {
        id: 'ts_bitsat_03',
        title: 'BITSAT Speed & Accuracy Booster (130 Qs)',
        subtitle: 'Speed math and analytical logic sprint test series',
        slug: 'bitsat-speed-accuracy-booster',
        badgeCode: 'BITSAT',
        examType: 'BITSAT',
        format: 'Full Mock',
        difficulty: 'Medium',
        durationMinutes: 180,
        totalQuestions: 130,
        totalMarks: 390,
        subjects: ['Physics', 'Chemistry', 'Mathematics', 'Logical Reasoning', 'English'],
        targetBatches: ['Class 12 Crash Course: Target JEE 2027'],
        batch: 'Class 12 Crash Course: Target JEE 2027',
        status: 'Published',
        attemptsCount: 168,
        totalTests: 5,
        testsBreakdown: { published: 5, draft: 0, scheduled: 0 }
    },
    {
        id: 'ts_jee_calc_04',
        title: 'Integral Calculus & Differential Equations Deep Drill',
        subtitle: 'Definite integrals, area under curves and differential equations',
        slug: 'integral-calculus-differential-equations',
        badgeCode: 'JEE MAIN',
        examType: 'JEE Main',
        format: 'Chapter Test',
        difficulty: 'Hard',
        durationMinutes: 60,
        totalQuestions: 25,
        totalMarks: 100,
        subjects: ['Mathematics'],
        targetBatches: ['Ultimate 2-Year Live Classroom'],
        batch: 'Ultimate 2-Year Live Classroom',
        status: 'Published',
        attemptsCount: 96,
        totalTests: 4,
        testsBreakdown: { published: 4, draft: 0, scheduled: 0 }
    },
    {
        id: 'ts_chem_05',
        title: 'Organic Reaction Mechanisms & Named Reactions',
        subtitle: 'Sn1, Sn2, E1, E2, Aldol, Cannizzaro and Grignard reagents',
        slug: 'organic-reaction-mechanisms-named-reactions',
        badgeCode: 'JEE MAIN',
        examType: 'JEE Main',
        format: 'Chapter Test',
        difficulty: 'Medium',
        durationMinutes: 60,
        totalQuestions: 25,
        totalMarks: 100,
        subjects: ['Chemistry'],
        targetBatches: ['1-Year Repeater/Dropper Rank Accelerator'],
        batch: '1-Year Repeater/Dropper Rank Accelerator',
        status: 'Published',
        attemptsCount: 54,
        totalTests: 3,
        testsBreakdown: { published: 3, draft: 0, scheduled: 0 }
    },
    {
        id: 'ts_phy_06',
        title: 'Rotational Dynamics & Rigid Body Mechanics',
        subtitle: 'Moment of inertia, torque, pure rolling and angular momentum conservation',
        slug: 'rotational-dynamics-rigid-body-mechanics',
        badgeCode: 'JEE ADVANCED',
        examType: 'JEE Advanced',
        format: 'Chapter Test',
        difficulty: 'Hard',
        durationMinutes: 90,
        totalQuestions: 20,
        totalMarks: 80,
        subjects: ['Physics'],
        targetBatches: ['Ultimate 2-Year Live Classroom'],
        batch: 'Ultimate 2-Year Live Classroom',
        status: 'Published',
        attemptsCount: 38,
        totalTests: 4,
        testsBreakdown: { published: 4, draft: 0, scheduled: 0 }
    },
    {
        id: 'ts_electro_07',
        title: 'Electrodynamics & Magnetism Mastery Drill',
        subtitle: 'Gauss Law, Biot-Savart, Ampere circuits and electromagnetic induction',
        slug: 'electrodynamics-magnetism-mastery',
        badgeCode: 'JEE MAIN',
        examType: 'JEE Main',
        format: 'Part Test',
        difficulty: 'Hard',
        durationMinutes: 90,
        totalQuestions: 30,
        totalMarks: 120,
        subjects: ['Physics'],
        targetBatches: ['Ultimate 2-Year Live Classroom'],
        batch: 'Ultimate 2-Year Live Classroom',
        status: 'Published',
        attemptsCount: 14,
        totalTests: 4,
        testsBreakdown: { published: 4, draft: 0, scheduled: 0 }
    },
    {
        id: 'ts_draft_08',
        title: 'Modern Physics & Nuclear Chemistry Speed Test',
        subtitle: 'Photoelectric effect, de Broglie, Bohr model and radioactivity decay',
        slug: 'modern-physics-nuclear-chemistry',
        badgeCode: 'JEE MAIN',
        examType: 'JEE Main',
        format: 'Part Test',
        difficulty: 'Medium',
        durationMinutes: 60,
        totalQuestions: 25,
        totalMarks: 100,
        subjects: ['Physics', 'Chemistry'],
        targetBatches: ['Foundation Math Drill (Class 11)'],
        batch: 'Foundation Math Drill (Class 11)',
        status: 'Draft',
        attemptsCount: 0,
        totalTests: 2,
        testsBreakdown: { published: 0, draft: 2, scheduled: 0 }
    },
    {
        id: 'ts_draft_09',
        title: 'Algebra Sprint: Matrices, Determinants & Permutations',
        subtitle: 'High speed solving shortcuts for IIT JEE Algebra',
        slug: 'algebra-sprint-matrices-permutations',
        badgeCode: 'JEE ADVANCED',
        examType: 'JEE Advanced',
        format: 'Chapter Test',
        difficulty: 'Hard',
        durationMinutes: 75,
        totalQuestions: 20,
        totalMarks: 80,
        subjects: ['Mathematics'],
        targetBatches: ['Ultimate 2-Year Live Classroom'],
        batch: 'Ultimate 2-Year Live Classroom',
        status: 'Draft',
        attemptsCount: 0,
        totalTests: 3,
        testsBreakdown: { published: 0, draft: 3, scheduled: 0 }
    },
    {
        id: 'ts_draft_10',
        title: 'BITSAT English Proficiency & Verbal Logic Drill',
        subtitle: 'Vocabulary, analogies, reading comprehension and syntax rules',
        slug: 'bitsat-english-proficiency-logic',
        badgeCode: 'BITSAT',
        examType: 'BITSAT',
        format: 'Part Test',
        difficulty: 'Medium',
        durationMinutes: 45,
        totalQuestions: 30,
        totalMarks: 90,
        subjects: ['English', 'Logical Reasoning'],
        targetBatches: ['Class 12 Crash Course: Target JEE 2027'],
        batch: 'Class 12 Crash Course: Target JEE 2027',
        status: 'Draft',
        attemptsCount: 0,
        totalTests: 2,
        testsBreakdown: { published: 0, draft: 2, scheduled: 0 }
    },
    {
        id: 'ts_sched_11',
        title: 'All-India Open Scholarship CBT Mock Examination',
        subtitle: 'Nationwide CBT benchmark test with national percentile ranking',
        slug: 'all-india-open-scholarship-mock',
        badgeCode: 'JEE MAIN',
        examType: 'JEE Main',
        format: 'Full Mock',
        difficulty: 'Hard',
        durationMinutes: 180,
        totalQuestions: 75,
        totalMarks: 300,
        subjects: ['Physics', 'Chemistry', 'Mathematics'],
        targetBatches: ['All Enrolled Aspirants'],
        batch: 'All Enrolled Aspirants',
        status: 'Scheduled',
        schedule: {
            startWindow: new Date('2026-11-05T14:30:00.000Z'),
            endWindow: new Date('2026-11-12T14:30:00.000Z'),
            autoSubmit: true,
            computeRank: true
        },
        attemptsCount: 0,
        totalTests: 1,
        testsBreakdown: { published: 0, draft: 0, scheduled: 1 }
    },
    {
        id: 'test-class8-olympiad-math-01',
        title: 'REVIEW TEST (DLP) - Paper 1',
        subtitle: 'Class 8 Foundation & Olympiad Math Speed Mastery',
        slug: 'class-8-foundation-olympiad-math-speed-mastery',
        badgeCode: 'CLASS 8',
        examType: 'Class 8',
        format: 'Full Mock',
        difficulty: 'Moderate',
        durationMinutes: 180,
        totalQuestions: 6,
        totalMarks: 24,
        subjects: ['Mathematics'],
        schedule: {
            startWindow: '2026-11-25T09:00:00.000Z',
            endWindow: '2026-11-25T23:59:59.000Z'
        },
        markingScheme: { correct: 4, incorrect: 1, unattempted: 0 },
        instructions: [
            'Foundation mock designed specifically for Class 8 school excellence and Olympiad readiness.',
            'Marking Scheme: +4 marks for correct choice, -1 mark penalty for incorrect choice.',
            'Apply DK Sir 20-30s inspection shortcuts for algebraic equations.'
        ],
        status: 'Published',
        isFree: true,
        targetClass: 'Class 8',
        targetCohort: 'Class 8',
        batch: 'Class 8 Foundation & Olympiad Batch',
        targetBatches: ['Class 8 Foundation & Olympiad Batch'],
        questions: [
            {
                id: 'c8-m-q1',
                questionNumber: 1,
                subject: 'Mathematics',
                chapter: 'Linear Equations in One Variable',
                statement: 'Solve for x: 3(x - 3) = 5(2x + 1). The value of x is:',
                options: [
                    { id: 'A', text: '-2' },
                    { id: 'B', text: '2' },
                    { id: 'C', text: '-14/7' },
                    { id: 'D', text: '-2/7' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Linear expansion: a(x - b) = c(dx + e)',
                explanation: '3(x - 3) = 5(2x + 1) ⇒ 3x - 9 = 10x + 5 ⇒ 3x - 10x = 5 + 9 ⇒ -7x = 14 ⇒ x = -2.'
            },
            {
                id: 'c8-m-q2',
                questionNumber: 2,
                subject: 'Mathematics',
                chapter: 'Squares and Square Roots',
                statement: 'What is the least natural number that must be added to 1750 to make it a perfect square?',
                options: [
                    { id: 'A', text: '14' },
                    { id: 'B', text: '16' },
                    { id: 'C', text: '24' },
                    { id: 'D', text: '12' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Perfect square proximity: 41² = 1681, 42² = 1764',
                explanation: 'We know 41² = 1681 and 42² = 1764. Since 1750 lies between 1681 and 1764, the next perfect square is 1764. The least number to add = 1764 - 1750 = 14.'
            },
            {
                id: 'c8-m-q3',
                questionNumber: 3,
                subject: 'Mathematics',
                chapter: 'Exponents and Powers',
                statement: 'If 2^(x-1) + 2^(x+1) = 320, find the integer value of x.',
                options: [
                    { id: 'A', text: '5' },
                    { id: 'B', text: '6' },
                    { id: 'C', text: '7' },
                    { id: 'D', text: '8' }
                ],
                correctAnswer: 'C',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Factor out common exponent: 2^(x-1)[1 + 2²] = 320',
                explanation: '2^(x-1) + 2^(x+1) = 2^(x-1)(1 + 2²) = 2^(x-1) × 5 = 320. Hence 2^(x-1) = 320/5 = 64 = 2⁶. Therefore x - 1 = 6 ⇒ x = 7.'
            },
            {
                id: 'c8-m-q4',
                questionNumber: 4,
                subject: 'Mathematics',
                chapter: 'Understanding Quadrilaterals',
                statement: 'The sum of all interior angles of a regular polygon is 1080°. How many sides does this polygon have?',
                options: [
                    { id: 'A', text: '6' },
                    { id: 'B', text: '7' },
                    { id: 'C', text: '8' },
                    { id: 'D', text: '10' }
                ],
                correctAnswer: 'C',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Interior angle sum = (n - 2) × 180°',
                explanation: '(n - 2) × 180° = 1080° ⇒ n - 2 = 1080/180 = 6 ⇒ n = 8 (Octagon).'
            },
            {
                id: 'c8-m-q5',
                questionNumber: 5,
                subject: 'Mathematics',
                chapter: 'Algebraic Expressions & Identities',
                statement: 'If x + (1/x) = 5, find the value of x² + (1/x²).',
                options: [
                    { id: 'A', text: '23' },
                    { id: 'B', text: '25' },
                    { id: 'C', text: '27' },
                    { id: 'D', text: '21' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: '(x + 1/x)² = x² + 1/x² + 2',
                explanation: 'Squaring both sides: (x + 1/x)² = 5² ⇒ x² + 1/x² + 2 = 25 ⇒ x² + 1/x² = 25 - 2 = 23.'
            },
            {
                id: 'c8-m-q6',
                questionNumber: 6,
                subject: 'Mathematics',
                chapter: 'Mensuration',
                statement: 'A cylindrical water tank has radius 7 m and height 10 m. What is its total surface area? (Take π = 22/7)',
                options: [
                    { id: 'A', text: '748 m²' },
                    { id: 'B', text: '616 m²' },
                    { id: 'C', text: '440 m²' },
                    { id: 'D', text: '880 m²' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Total Surface Area = 2πr(r + h)',
                explanation: 'TSA = 2 × (22/7) × 7 × (7 + 10) = 44 × 17 = 748 m².'
            }
        ]
    },
    {
        id: 'test-class8-review-test-dlp-02',
        title: 'REVIEW TEST (DLP) - Paper 2',
        subtitle: 'Class 8 Term 1 Physics & Chemistry Diagnostic CBT Mock',
        slug: 'class-8-review-test-dlp-paper-2',
        badgeCode: 'MISSED TEST',
        examType: 'Class 8',
        format: 'Full Mock',
        difficulty: 'Moderate',
        durationMinutes: 180,
        totalQuestions: 5,
        totalMarks: 20,
        subjects: ['Physics', 'Chemistry'],
        schedule: {
            startWindow: '2026-11-21T09:00:00.000Z',
            endWindow: '2026-11-22T23:59:59.000Z'
        },
        markingScheme: { correct: 4, incorrect: 1, unattempted: 0 },
        instructions: [
            'Term 1 diagnostic test evaluating fundamental science principles and concepts.',
            'Marking Scheme: +4 marks for correct choice, -1 mark penalty for incorrect choice.',
            'Solve with DK Sir shortcut inspection methods.'
        ],
        status: 'Published',
        isFree: true,
        targetClass: 'Class 8',
        targetCohort: 'Class 8',
        batch: 'Class 8 Foundation & Olympiad Batch',
        targetBatches: ['Class 8 Foundation & Olympiad Batch'],
        questions: [
            {
                id: 'c8-p2-q1',
                questionNumber: 1,
                subject: 'Physics',
                chapter: 'Force and Pressure',
                statement: 'A rectangular brick of weight 50 N has dimensions 20 cm × 10 cm × 5 cm. The maximum pressure it can exert on a flat table is:',
                options: [
                    { id: 'A', text: '10,000 Pa' },
                    { id: 'B', text: '5,000 Pa' },
                    { id: 'C', text: '2,500 Pa' },
                    { id: 'D', text: '1,000 Pa' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Maximum Pressure = Force / Minimum Area',
                explanation: 'Min area = 10 cm × 5 cm = 50 cm² = 0.005 m². Max Pressure = 50 N / 0.005 m² = 10,000 Pa.'
            },
            {
                id: 'c8-p2-q2',
                questionNumber: 2,
                subject: 'Physics',
                chapter: 'Light',
                statement: 'Two plane mirrors are placed at an angle of 60° to each other. The number of images of a point object formed between them is:',
                options: [
                    { id: 'A', text: '5' },
                    { id: 'B', text: '6' },
                    { id: 'C', text: '7' },
                    { id: 'D', text: '4' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Number of images = (360° / θ) - 1',
                explanation: '360° / 60° = 6 (even integer). Number of images = 6 - 1 = 5.'
            },
            {
                id: 'c8-p2-q3',
                questionNumber: 3,
                subject: 'Chemistry',
                chapter: 'Metals and Non-Metals',
                statement: 'Which of the following non-metals is liquid at room temperature?',
                options: [
                    { id: 'A', text: 'Bromine' },
                    { id: 'B', text: 'Mercury' },
                    { id: 'C', text: 'Chlorine' },
                    { id: 'D', text: 'Iodine' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Liquid non-metal at RT is Bromine (Br₂)',
                explanation: 'Bromine is the only non-metal that exists as a liquid at standard room temperature. Mercury is a metal.'
            },
            {
                id: 'c8-p2-q4',
                questionNumber: 4,
                subject: 'Chemistry',
                chapter: 'Combustion and Flame',
                statement: 'Calorific value of LPG is approximately 55,000 kJ/kg. If 2 kg of LPG is burned completely, the heat produced is:',
                options: [
                    { id: 'A', text: '110,000 kJ' },
                    { id: 'B', text: '55,000 kJ' },
                    { id: 'C', text: '27,500 kJ' },
                    { id: 'D', text: '220,000 kJ' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Heat = Mass × Calorific value',
                explanation: 'Heat produced = 2 kg × 55,000 kJ/kg = 110,000 kJ.'
            },
            {
                id: 'c8-p2-q5',
                questionNumber: 5,
                subject: 'Physics',
                chapter: 'Sound',
                statement: 'An ultrasound wave travels in water at 1500 m/s. If its frequency is 30 kHz, what is its wavelength?',
                options: [
                    { id: 'A', text: '0.05 m' },
                    { id: 'B', text: '0.5 m' },
                    { id: 'C', text: '5 m' },
                    { id: 'D', text: '0.005 m' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'λ = v / f',
                explanation: 'λ = 1500 m/s / 30,000 Hz = 0.05 m = 5 cm.'
            }
        ]
    },
    {
        id: 'test-class8-science-math-02',
        title: 'MINOR TEST (OLTS)',
        subtitle: 'Class 8 Foundation Science & Math Diagnostic CBT',
        slug: 'class-8-foundation-science-math-diagnostic-cbt',
        badgeCode: 'CLASS 8',
        examType: 'Class 8',
        format: 'Part Test',
        difficulty: 'Moderate',
        durationMinutes: 180,
        totalQuestions: 5,
        totalMarks: 20,
        subjects: ['Physics', 'Chemistry', 'Mathematics'],
        schedule: {
            startWindow: '2026-11-22T09:00:00.000Z',
            endWindow: '2026-11-28T23:59:59.000Z'
        },
        markingScheme: { correct: 4, incorrect: 1, unattempted: 0 },
        instructions: [
            'Multi-subject diagnostic test evaluating fundamental science and quantitative logic.',
            'Marking Scheme: +4 for correct option, -1 for incorrect option.',
            'Check all units carefully before finalizing response.'
        ],
        status: 'Published',
        isFree: true,
        targetClass: 'Class 8',
        targetCohort: 'Class 8',
        batch: 'Class 8 Foundation & Olympiad Batch',
        targetBatches: ['Class 8 Foundation & Olympiad Batch'],
        questions: [
            {
                id: 'c8-sm-q1',
                questionNumber: 1,
                subject: 'Physics',
                chapter: 'Force and Pressure',
                statement: 'A wooden block of weight 100 N rests on an area of 0.25 m². The pressure exerted by the block on the surface is:',
                options: [
                    { id: 'A', text: '400 Pa' },
                    { id: 'B', text: '25 Pa' },
                    { id: 'C', text: '250 Pa' },
                    { id: 'D', text: '100 Pa' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Pressure = Force / Area',
                explanation: 'Pressure = F / A = 100 N / 0.25 m² = 400 N/m² = 400 Pa.'
            },
            {
                id: 'c8-sm-q2',
                questionNumber: 2,
                subject: 'Physics',
                chapter: 'Sound',
                statement: 'A pendulum oscillates 40 times in 4 seconds. What is its frequency and time period?',
                options: [
                    { id: 'A', text: '10 Hz, 0.1 s' },
                    { id: 'B', text: '4 Hz, 0.25 s' },
                    { id: 'C', text: '0.1 Hz, 10 s' },
                    { id: 'D', text: '40 Hz, 4 s' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Frequency = Oscillations / Time, T = 1 / f',
                explanation: 'Frequency f = 40 / 4 = 10 Hz. Time period T = 1 / f = 1 / 10 = 0.1 s.'
            },
            {
                id: 'c8-sm-q3',
                questionNumber: 3,
                subject: 'Chemistry',
                chapter: 'Combustion and Flame',
                statement: 'Which zone of a candle flame is the hottest and is used by goldsmiths for melting gold and silver?',
                options: [
                    { id: 'A', text: 'Outer non-luminous zone (blue)' },
                    { id: 'B', text: 'Middle luminous zone (yellow)' },
                    { id: 'C', text: 'Innermost dark zone (black)' },
                    { id: 'D', text: 'Central zone' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Complete combustion in outer zone',
                explanation: 'The outermost zone undergoes complete combustion due to ample oxygen supply and is the hottest zone (blue in color).'
            },
            {
                id: 'c8-sm-q4',
                questionNumber: 4,
                subject: 'Mathematics',
                chapter: 'Rational Numbers',
                statement: 'The additive inverse of -7/19 added to the multiplicative inverse of 19/7 is equal to:',
                options: [
                    { id: 'A', text: '14/19' },
                    { id: 'B', text: '0' },
                    { id: 'C', text: '1' },
                    { id: 'D', text: '-14/19' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Additive inverse of a is -a; Multiplicative inverse of a/b is b/a',
                explanation: 'Additive inverse of -7/19 = 7/19. Multiplicative inverse of 19/7 = 7/19. Their sum = 7/19 + 7/19 = 14/19.'
            },
            {
                id: 'c8-sm-q5',
                questionNumber: 5,
                subject: 'Mathematics',
                chapter: 'Comparing Quantities',
                statement: 'An article marked at ₹800 is sold for ₹704 after a festival discount. The discount percentage is:',
                options: [
                    { id: 'A', text: '12%' },
                    { id: 'B', text: '10%' },
                    { id: 'C', text: '15%' },
                    { id: 'D', text: '8%' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Discount % = (Discount / Marked Price) × 100',
                explanation: 'Discount = 800 - 704 = ₹96. Discount % = (96 / 800) × 100 = 12%.'
            }
        ]
    },
    {
        id: 'test-class9-foundation-math-01',
        title: 'Class 9 Foundation & IIT Bridge: Number Systems & Polynomials',
        subtitle: 'Coordinate geometry, polynomials, Heron formula & inspection rules for Class 9 students.',
        slug: 'class-9-foundation-iit-bridge-number-systems-polynomials',
        badgeCode: 'CLASS 9',
        examType: 'Class 9',
        format: 'Full Mock',
        difficulty: 'Moderate',
        durationMinutes: 60,
        totalQuestions: 5,
        totalMarks: 20,
        subjects: ['Mathematics'],
        markingScheme: { correct: 4, incorrect: 1, unattempted: 0 },
        instructions: [
            'Comprehensive Class 9 foundation mock bridging CBSE basics with early JEE problem concepts.',
            'Marking Scheme: +4 for correct choice, -1 for incorrect choice.'
        ],
        status: 'Published',
        isFree: true,
        targetClass: 'Class 9',
        targetCohort: 'Class 9',
        batch: 'Class 9 Foundation & Olympiad Batch',
        targetBatches: ['Class 9 Foundation & Olympiad Batch'],
        questions: [
            {
                id: 'c9-m-q1',
                questionNumber: 1,
                subject: 'Mathematics',
                chapter: 'Number Systems',
                statement: 'Express 0.2353535... (with 35 repeating) as a rational number p/q in simplest form:',
                options: [
                    { id: 'A', text: '233 / 990' },
                    { id: 'B', text: '235 / 999' },
                    { id: 'C', text: '235 / 990' },
                    { id: 'D', text: '23 / 99' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Shortcut: (Total number - Non-repeating part) / 990',
                explanation: 'Let x = 0.23535... 10x = 2.3535... and 1000x = 235.3535... Subtracting gives 990x = 233 ⇒ x = 233/990.'
            },
            {
                id: 'c9-m-q2',
                questionNumber: 2,
                subject: 'Mathematics',
                chapter: 'Polynomials',
                statement: 'If (x - 2) is a factor of polynomial P(x) = 2x³ - 3x² + kx - 6, find the value of k.',
                options: [
                    { id: 'A', text: '1' },
                    { id: 'B', text: '-1' },
                    { id: 'C', text: '2' },
                    { id: 'D', text: '-2' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Factor Theorem: P(2) = 0',
                explanation: 'P(2) = 2(8) - 3(4) + 2k - 6 = 16 - 12 + 2k - 6 = 2k - 2 = 0 ⇒ 2k = 2 ⇒ k = 1.'
            },
            {
                id: 'c9-m-q3',
                questionNumber: 3,
                subject: 'Mathematics',
                chapter: 'Coordinate Geometry',
                statement: 'The perpendicular distance of the point P(-3, 4) from the y-axis is:',
                options: [
                    { id: 'A', text: '3 units' },
                    { id: 'B', text: '4 units' },
                    { id: 'C', text: '5 units' },
                    { id: 'D', text: '-3 units' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Perpendicular distance from y-axis = |x-coordinate|',
                explanation: 'The perpendicular distance from the y-axis is the absolute value of the x-coordinate: |-3| = 3 units.'
            },
            {
                id: 'c9-m-q4',
                questionNumber: 4,
                subject: 'Mathematics',
                chapter: 'Herons Formula',
                statement: 'The perimeter of a triangular field is 540 m and its sides are in the ratio 25 : 17 : 12. Its area is:',
                options: [
                    { id: 'A', text: '9000 m²' },
                    { id: 'B', text: '4500 m²' },
                    { id: 'C', text: '18000 m²' },
                    { id: 'D', text: '6000 m²' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Herons Formula: Area = √[s(s-a)(s-b)(s-c)]',
                explanation: '25x + 17x + 12x = 54x = 540 ⇒ x = 10. Sides are 250, 170, 120. Semi-perimeter s = 270. Area = √[270 × 20 × 100 × 150] = 9000 m².'
            },
            {
                id: 'c9-m-q5',
                questionNumber: 5,
                subject: 'Mathematics',
                chapter: 'Lines and Angles',
                statement: 'In a triangle ABC, if ∠A - ∠B = 15° and ∠B - ∠C = 30°, then ∠A is equal to:',
                options: [
                    { id: 'A', text: '80°' },
                    { id: 'B', text: '65°' },
                    { id: 'C', text: '35°' },
                    { id: 'D', text: '75°' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Angle sum property: ∠A + ∠B + ∠C = 180°',
                explanation: 'Let ∠B = y. Then ∠A = y + 15° and ∠C = y - 30°. Sum = (y + 15) + y + (y - 30) = 3y - 15 = 180° ⇒ 3y = 195° ⇒ y = 65°. Thus ∠A = 65° + 15° = 80°.'
            }
        ]
    },
    {
        id: 'test-class10-ntse-boards-01',
        title: 'Class 10 NTSE & Board Accelerator: Quadratic Equations & Trigonometry',
        subtitle: 'Core quadratic equations, arithmetic progressions, trigonometry & NTSE Stage 1 simulation.',
        slug: 'class-10-ntse-board-accelerator-quadratic-equations-trigonometry',
        badgeCode: 'CLASS 10',
        examType: 'Class 10',
        format: 'Full Mock',
        difficulty: 'Moderate',
        durationMinutes: 75,
        totalQuestions: 5,
        totalMarks: 20,
        subjects: ['Mathematics'],
        markingScheme: { correct: 4, incorrect: 1, unattempted: 0 },
        instructions: [
            'Targeted for Class 10 CBSE Board & NTSE Stage 1 aspirants building JEE foundation.',
            'Marking Scheme: +4 for correct choice, -1 for incorrect choice.'
        ],
        status: 'Published',
        isFree: true,
        targetClass: 'Class 10',
        targetCohort: 'Class 10',
        batch: 'Class 10 NTSE & Foundation Batch',
        targetBatches: ['Class 10 NTSE & Foundation Batch'],
        questions: [
            {
                id: 'c10-m-q1',
                questionNumber: 1,
                subject: 'Mathematics',
                chapter: 'Quadratic Equations',
                statement: 'If the roots of the quadratic equation (k - 12)x² + 2(k - 12)x + 2 = 0 are real and equal, find the value of k (k ≠ 12):',
                options: [
                    { id: 'A', text: '14' },
                    { id: 'B', text: '12' },
                    { id: 'C', text: '16' },
                    { id: 'D', text: '10' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Equal roots condition: Discriminant D = b² - 4ac = 0',
                explanation: 'D = [2(k - 12)]² - 4(k - 12)(2) = 4(k - 12)[(k - 12) - 2] = 4(k - 12)(k - 14) = 0. Since k ≠ 12, k = 14.'
            },
            {
                id: 'c10-m-q2',
                questionNumber: 2,
                subject: 'Mathematics',
                chapter: 'Arithmetic Progressions',
                statement: 'If the nth term of an AP is given by aₙ = 5n - 3, then the sum of first 20 terms is:',
                options: [
                    { id: 'A', text: '990' },
                    { id: 'B', text: '1020' },
                    { id: 'C', text: '970' },
                    { id: 'D', text: '1050' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Sₙ = n/2 (a + l)',
                explanation: 'First term a₁ = 5(1) - 3 = 2. 20th term a₂₀ = 5(20) - 3 = 97. Sum S₂₀ = (20/2) × (2 + 97) = 10 × 99 = 990.'
            },
            {
                id: 'c10-m-q3',
                subject: 'Mathematics',
                questionNumber: 3,
                chapter: 'Trigonometry',
                statement: 'If tan θ + cot θ = 2, then the value of tan¹⁰ θ + cot¹⁰ θ is:',
                options: [
                    { id: 'A', text: '2' },
                    { id: 'B', text: '1' },
                    { id: 'C', text: '20' },
                    { id: 'D', text: '10' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'tan θ + 1/tan θ = 2 ⇒ tan θ = 1',
                explanation: 'tan θ + 1/tan θ = 2 ⇒ tan² θ - 2 tan θ + 1 = 0 ⇒ (tan θ - 1)² = 0 ⇒ tan θ = 1. Thus cot θ = 1. So tan¹⁰ θ + cot¹⁰ θ = 1¹⁰ + 1¹⁰ = 2.'
            },
            {
                id: 'c10-m-q4',
                questionNumber: 4,
                subject: 'Mathematics',
                chapter: 'Coordinate Geometry',
                statement: 'The coordinates of the point which divides the line segment joining (4, -3) and (8, 5) in the ratio 3 : 1 internally are:',
                options: [
                    { id: 'A', text: '(7, 3)' },
                    { id: 'B', text: '(7, -3)' },
                    { id: 'C', text: '(6, 1)' },
                    { id: 'D', text: '(5, 2)' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Section Formula: x = (mx₂ + nx₁)/(m + n), y = (my₂ + ny₁)/(m + n)',
                explanation: 'x = (3×8 + 1×4)/(3+1) = (24+4)/4 = 7. y = (3×5 + 1×(-3))/(3+1) = (15-3)/4 = 3. Point is (7, 3).'
            },
            {
                id: 'c10-m-q5',
                questionNumber: 5,
                subject: 'Mathematics',
                chapter: 'Circles',
                statement: 'From a point P, the length of the tangent to a circle is 24 cm and the distance of P from the center is 25 cm. The radius of the circle is:',
                options: [
                    { id: 'A', text: '7 cm' },
                    { id: 'B', text: '12 cm' },
                    { id: 'C', text: '15 cm' },
                    { id: 'D', text: '24.5 cm' }
                ],
                correctAnswer: 'A',
                marks: 4,
                negativeMarks: 1,
                formulaKey: 'Pythagorean Triplet: r² + L² = d²',
                explanation: 'The tangent is perpendicular to the radius at the point of contact. r = √(25² - 24²) = √(625 - 576) = √49 = 7 cm.'
            }
        ]
    }
];
const SEED_TEST_SERIES = [...BASE_SEED_TEST_SERIES, ...PART_TESTS_DATA];
const TEST_SERIES_CACHE_PREFIX = 'test_series:';
const TEST_SERIES_LIST_TTL_SECONDS = 30;
const TEST_SERIES_ITEM_TTL_SECONDS = 60;
// Shared Redis invalidation helper for test series listings and public previews
export const invalidateTestSeriesCache = async () => {
    await cacheDelPattern(`${TEST_SERIES_CACHE_PREFIX}*`);
};
/**
 * Automatically publishes any tests that were Scheduled and whose scheduled startWindow has arrived.
 * Updates MongoDB in real-time, invalidates cache, and notifies via WebSocket.
 */
let lastScheduledPublishCheckAt = 0;
const SCHEDULED_PUBLISH_MIN_INTERVAL_MS = 15000;
export const publishDueScheduledTests = async (force = false) => {
    if (mongoose.connection.readyState !== 1)
        return 0;
    const nowMs = Date.now();
    if (!force && nowMs - lastScheduledPublishCheckAt < SCHEDULED_PUBLISH_MIN_INTERVAL_MS) {
        return 0;
    }
    lastScheduledPublishCheckAt = nowMs;
    const published = await withDistributedLock('scheduler:publish-due-tests', 25000, async () => {
        try {
            const now = new Date();
            // Query scheduled tests that have reached or passed their opening window
            const dueTests = await TestSeries.find({
                status: 'Scheduled',
                'schedule.startWindow': { $exists: true, $lte: now }
            })
                .select('_id id title status schedule')
                .lean()
                .maxTimeMS(3000);
            if (!dueTests || dueTests.length === 0)
                return 0;
            const dueIds = dueTests.map((t) => t._id);
            await TestSeries.updateMany({ _id: { $in: dueIds }, status: 'Scheduled' }, { $set: { status: 'Published' } });
            await invalidateTestSeriesCache();
            dueTests.forEach((t) => {
                broadcastTestSeriesUpdated({ ...t, status: 'Published' });
            });
            logger.info({ count: dueTests.length, titles: dueTests.map((t) => t.title) }, '[Auto-Publisher] Published scheduled tests to live');
            return dueTests.length;
        }
        catch (err) {
            logger.error({ err: err?.message || err }, '[publishDueScheduledTests Error]');
            return 0;
        }
    });
    return published.executed && typeof published.result === 'number' ? published.result : 0;
};
// Check every 30 seconds for scheduled tests reaching publication window (.unref() ensures clean process/test exit)
setInterval(() => {
    publishDueScheduledTests(true).catch(() => { });
}, 30000).unref();
export const getAllTestSeries = async (req, res) => {
    try {
        // Non-blocking throttled check (at most once per 15s via distributed lock) so catalog reads stay fast
        publishDueScheduledTests(false).catch(() => { });
        // Prevent browser & CDN caching so newly published tests appear instantly
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        const { examType, format, status, search, page, limit } = req.query;
        const filter = {};
        const andClauses = [];
        if (examType && examType !== 'ALL' && examType !== 'All') {
            const etStr = String(examType).trim();
            if (etStr === 'Class 8') {
                andClauses.push({
                    $or: [
                        { examType: 'Class 8' },
                        { badgeCode: 'CLASS 8' },
                        { targetClass: 'Class 8' },
                        { title: { $regex: /clas{1,2}\s*8|foundation\s*8/i } },
                        { subtitle: { $regex: /clas{1,2}\s*8|foundation\s*8/i } }
                    ]
                });
            }
            else if (etStr === 'Class 9') {
                andClauses.push({
                    $or: [
                        { examType: 'Class 9' },
                        { badgeCode: 'CLASS 9' },
                        { targetClass: 'Class 9' },
                        { title: { $regex: /clas{1,2}\s*9|foundation\s*9/i } },
                        { subtitle: { $regex: /clas{1,2}\s*9|foundation\s*9/i } }
                    ]
                });
            }
            else if (etStr === 'Class 10') {
                andClauses.push({
                    $or: [
                        { examType: 'Class 10' },
                        { badgeCode: 'CLASS 10' },
                        { targetClass: 'Class 10' },
                        { title: { $regex: /clas{1,2}\s*10|foundation\s*10/i } },
                        { subtitle: { $regex: /clas{1,2}\s*10|foundation\s*10/i } }
                    ]
                });
            }
            else if (etStr === 'Class 11 & 12') {
                andClauses.push({
                    $or: [
                        { examType: { $in: ['Class 11', 'Class 12', 'Class 11 & 12'] } },
                        { targetClass: { $regex: /11|12/i } },
                        { title: { $regex: /clas{1,2}\s*11|clas{1,2}\s*12|11th|12th/i } }
                    ]
                });
            }
            else if (etStr === 'Class 11') {
                andClauses.push({
                    $or: [
                        { examType: 'Class 11' },
                        { targetClass: { $regex: /clas{1,2}\s*11|11th/i } },
                        { title: { $regex: /clas{1,2}\s*11|11th/i } },
                        { subtitle: { $regex: /clas{1,2}\s*11|11th/i } }
                    ]
                });
            }
            else if (etStr === 'Class 12') {
                andClauses.push({
                    $or: [
                        { examType: 'Class 12' },
                        { targetClass: { $regex: /clas{1,2}\s*12|12th/i } },
                        { title: { $regex: /clas{1,2}\s*12|12th/i } },
                        { subtitle: { $regex: /clas{1,2}\s*12|12th/i } }
                    ]
                });
            }
            else if (etStr === 'Full Length Paper') {
                andClauses.push({
                    $or: [
                        { examType: 'Full Length Paper' },
                        { targetClass: 'Full Length Paper' },
                        { badgeCode: { $regex: /^full\s*length/i } },
                        { title: { $regex: /full\s*length/i } }
                    ]
                });
            }
            else if (etStr === 'CBT') {
                andClauses.push({
                    $or: [
                        { examType: 'CBT' },
                        { targetClass: 'CBT' },
                        { badgeCode: { $regex: /cbt/i } },
                        { title: { $regex: /cbt/i } }
                    ]
                });
            }
            else if (etStr === 'JEE Advanced' || /jee\s*adv/i.test(etStr)) {
                andClauses.push({
                    $or: [
                        { examType: 'JEE Advanced' },
                        { title: { $regex: /jee\s*adv|advanced/i } },
                        { subtitle: { $regex: /jee\s*adv|advanced/i } },
                        { badgeCode: { $regex: /adv/i } }
                    ]
                });
            }
            else if (etStr === 'BITSAT' || /bitsat/i.test(etStr)) {
                andClauses.push({
                    $or: [
                        { examType: 'BITSAT' },
                        { title: { $regex: /bitsat/i } },
                        { subtitle: { $regex: /bitsat/i } },
                        { badgeCode: { $regex: /bitsat/i } }
                    ]
                });
            }
            else if (typeof examType === 'string') {
                filter.examType = examType;
            }
        }
        if (typeof format === 'string' && format && format !== 'ALL' && format !== 'All') {
            filter.format = format;
        }
        if (typeof status === 'string' && status && status !== 'ALL' && status !== 'All') {
            filter.status = status;
        }
        if (search) {
            const q = escapeRegex(String(search).trim());
            andClauses.push({
                $or: [
                    { title: { $regex: q, $options: 'i' } },
                    { subtitle: { $regex: q, $options: 'i' } },
                    { slug: { $regex: q, $options: 'i' } }
                ]
            });
        }
        const requester = req.user;
        const requesterRole = String(requester?.role || '').toUpperCase();
        const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY'].includes(requesterRole);
        // Security (C-04): Non-admins must never see Draft or Scheduled test series
        if (!isAdmin) {
            andClauses.push({ status: { $nin: ['Draft', 'Scheduled'] } });
        }
        if (andClauses.length > 0) {
            filter.$and = andClauses;
        }
        const projection = (req.query.includeQuestions === 'false' || req.query.excludeQuestions === 'true')
            ? { questions: 0, 'sections.questions': 0 }
            : {};
        const isForce = req.query.force === 'true' || req.query.force === '1';
        const buildListPayload = async () => {
            let items;
            let totalCount = 0;
            let paginationMeta = null;
            if (limit) {
                const pagination = getPagination(page, limit, 20, 100);
                paginationMeta = pagination;
                const [fetchedItems, total] = await Promise.all([
                    TestSeries.find(filter, projection)
                        .sort({ order: 1, createdAt: -1 })
                        .skip(pagination.skip)
                        .limit(pagination.limit)
                        .lean()
                        .maxTimeMS(15000),
                    TestSeries.countDocuments(filter)
                ]);
                items = fetchedItems;
                totalCount = total;
            }
            else {
                // Sorted in Node.js below (sanitizedItems.sort) to avoid MongoDB 32MB in-memory sort limits on large question arrays
                items = await TestSeries.find(filter, projection)
                    .lean()
                    .maxTimeMS(15000);
                totalCount = items.length;
            }
            // Exclude permanently deleted test series
            const deletedConfig = await CMSConfig.findOne({ key: 'deleted_test_series_ids' }).lean().catch(() => null);
            const deletedIds = Array.isArray(deletedConfig?.data) ? deletedConfig.data : [];
            // Filter DB items against deletedIds
            if (deletedIds.length > 0) {
                items = items.filter((it) => !deletedIds.includes(it.id) &&
                    !deletedIds.includes(it.slug) &&
                    !deletedIds.includes(String(it._id)));
                totalCount = items.length;
            }
            const isInitialized = await CMSConfig.findOne({ key: 'test_series_initialized' }).lean().catch(() => null);
            // Only inject starter seed dataset if collection has NEVER been initialized and no tests were ever deleted
            if (!isInitialized && items.length === 0 && deletedIds.length === 0) {
                let seedFiltered = SEED_TEST_SERIES;
                if (examType && examType !== 'ALL' && examType !== 'All') {
                    const normExam = String(examType).toLowerCase();
                    seedFiltered = seedFiltered.filter((s) => String(s.examType).toLowerCase() === normExam ||
                        (s.badgeCode && String(s.badgeCode).toLowerCase().includes(normExam)));
                }
                if (format && format !== 'ALL' && format !== 'All') {
                    seedFiltered = seedFiltered.filter((s) => s.format === format);
                }
                if (seedFiltered.length > 0) {
                    items = seedFiltered;
                    totalCount = seedFiltered.length;
                }
            }
            const studentIdForList = requester?._id?.toString() || requester?.id;
            const enrolledCoursesForList = requester?.enrolledCourses || [];
            const sanitizedItems = items.map((it) => {
                const obj = { ...it };
                if (!obj.examType || obj.examType === 'JEE Main') {
                    const mainText = `${obj.title || ''} ${obj.badgeCode || ''}`.toLowerCase();
                    if (/\b(class\s*10|10th\s*class|class\s*10th|foundation\s*10|grade\s*10)\b/i.test(mainText)) {
                        obj.examType = 'Class 10';
                        obj.targetClass = 'Class 10';
                    }
                    else if (/\b(class\s*9|9th\s*class|class\s*9th|foundation\s*9|grade\s*9)\b/i.test(mainText)) {
                        obj.examType = 'Class 9';
                        obj.targetClass = 'Class 9';
                    }
                    else if (/\b(class\s*8|8th\s*class|class\s*8th|foundation\s*8|grade\s*8)\b/i.test(mainText)) {
                        obj.examType = 'Class 8';
                        obj.targetClass = 'Class 8';
                    }
                    else if (/\b(class\s*11|11th\s*class|class\s*11th|grade\s*11)\b/i.test(mainText)) {
                        obj.examType = 'Class 11';
                        obj.targetClass = 'Class 11';
                    }
                    else if (/\b(class\s*12|12th\s*class|class\s*12th|grade\s*12)\b/i.test(mainText)) {
                        obj.examType = 'Class 12';
                        obj.targetClass = 'Class 12';
                    }
                }
                if (!obj.markingScheme || typeof obj.markingScheme.correct !== 'number') {
                    obj.markingScheme = { correct: 4, incorrect: 1, unattempted: 0 };
                }
                if (!isAdmin) {
                    // Security (C-04): Never leak unlockedStudents list publicly
                    const unlockedList = Array.isArray(obj.unlockedStudents) ? obj.unlockedStudents : [];
                    const isPaidTest = obj.accessMode === 'paid' || obj.isFree === false;
                    const hasPurchased = Boolean(studentIdForList &&
                        (unlockedList.includes(studentIdForList) ||
                            enrolledCoursesForList.some((c) => {
                                const cId = typeof c === 'string' ? c : c?.courseId || c?.id;
                                return cId === obj.id || cId === obj.slug || cId === String(obj._id);
                            })));
                    delete obj.unlockedStudents;
                    // Enforce paywall on paid test series in list endpoint
                    if (isPaidTest && !hasPurchased) {
                        obj.isLocked = true;
                        obj.questions = [];
                    }
                    else if (Array.isArray(obj.questions)) {
                        // Never expose answer keys/explanations in catalog listing for non-admins
                        obj.questions = sanitizeQuestionsForStudent(obj.questions);
                    }
                    // Never expose raw solution PDF/video URLs in catalog listing for non-admins
                    if (obj.solutionRelease) {
                        obj.solutionRelease = {
                            enabled: Boolean(obj.solutionRelease.enabled),
                            releaseDelayHours: obj.solutionRelease.releaseDelayHours || 24,
                            hasPdf: Boolean(obj.solutionRelease.pdfUrl),
                            hasVideo: Boolean(obj.solutionRelease.videoUrl)
                        };
                    }
                }
                return obj;
            });
            sanitizedItems.sort((a, b) => {
                const ordA = typeof a.order === 'number' && a.order > 0 ? a.order : 999999;
                const ordB = typeof b.order === 'number' && b.order > 0 ? b.order : 999999;
                if (ordA !== ordB)
                    return ordA - ordB;
                return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
            });
            if (paginationMeta) {
                return {
                    success: true,
                    count: sanitizedItems.length,
                    total: totalCount,
                    page: paginationMeta.page,
                    totalPages: Math.ceil(totalCount / paginationMeta.limit),
                    hasMore: paginationMeta.page * paginationMeta.limit < totalCount,
                    data: sanitizedItems
                };
            }
            return {
                success: true,
                count: sanitizedItems.length,
                data: sanitizedItems
            };
        };
        const isAnonPublicList = !isAdmin && !requester;
        if (isAnonPublicList) {
            const safePart = (v, maxLen = 40) => String(v ?? '').trim().replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, maxLen);
            const excludeKey = Object.keys(projection).length > 0 ? 'nq' : 'fq';
            const listCacheKey = `${TEST_SERIES_CACHE_PREFIX}list:anon:${safePart(examType || 'ALL')}:${safePart(format || 'ALL')}:${safePart(status || 'ALL')}:${safePart(search || '')}:${safePart(page || '')}:${safePart(limit || '')}:${excludeKey}`;
            const { data: listPayload } = await cacheCoalescedFetch(listCacheKey, TEST_SERIES_LIST_TTL_SECONDS, buildListPayload, { bypassRead: isForce });
            res.status(200).json(listPayload);
            return;
        }
        const listPayload = await buildListPayload();
        res.status(200).json(listPayload);
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[getAllTestSeries Error]');
        res.status(500).json({
            success: false,
            message: error?.message || 'Failed to fetch test series'
        });
    }
};
const sanitizeQuestionsForStudent = (questions) => {
    if (!Array.isArray(questions))
        return [];
    return questions.map((q) => {
        const rawQ = q.toObject ? q.toObject() : { ...q };
        const { correctAnswer, numericalAnswer, formulaKey, explanation, explanationBlocks, shortcutTrick, videoSolutionUrl, pdfSolutionUrl, mathValidation, ...safeQ } = rawQ;
        return safeQ;
    });
};
// Strips detailed solutions/media during scheduled release delay, while preserving the official answer key
// for students who have already submitted the test.
const sanitizeSolutionsOnlyForStudent = (questions) => {
    if (!Array.isArray(questions))
        return [];
    return questions.map((q) => {
        const rawQ = q.toObject ? q.toObject() : { ...q };
        const { formulaKey, explanation, explanationBlocks, shortcutTrick, videoSolutionUrl, pdfSolutionUrl, mathValidation, ...safeQWithAnswerKey } = rawQ;
        return safeQWithAnswerKey;
    });
};
export const getTestSeriesByIdOrSlug = async (req, res) => {
    try {
        const param = String(req.params.id);
        const item = await TestSeries.findOne({
            $or: [
                { id: param },
                { slug: param },
                { _id: param.match(/^[0-9a-fA-F]{24}$/) ? param : null }
            ]
        });
        const requester = req.user;
        const requesterRole = String(requester?.role || '').toUpperCase();
        const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY'].includes(requesterRole);
        const deletedConfig = await CMSConfig.findOne({ key: 'deleted_test_series_ids' }).lean().catch(() => null);
        const deletedIds = Array.isArray(deletedConfig?.data) ? deletedConfig.data : [];
        if (deletedIds.includes(param) || (item && (deletedIds.includes(item.id) || deletedIds.includes(item.slug) || deletedIds.includes(String(item._id)) || deletedIds.includes(item.title)))) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        if (!item) {
            if (!deletedIds.includes(param)) {
                const fallbackItem = SEED_TEST_SERIES.find((s) => (s.id === param || s.slug === param) && !deletedIds.includes(s.id) && !deletedIds.includes(s.slug) && !deletedIds.includes(s.title));
                if (fallbackItem) {
                    const safeFallback = { ...fallbackItem };
                    const isReviewOrResults = Boolean(req.query.includeSolutions === 'true' ||
                        req.query.view === 'review' ||
                        req.query.view === 'solutions' ||
                        req.query.view === 'results');
                    const isSolutionDelayed = Boolean(safeFallback.solutionRelease?.enabled &&
                        Number(safeFallback.solutionRelease?.releaseDelayHours ?? 24) > 0);
                    const allowSolutions = Boolean(isAdmin ||
                        (isReviewOrResults && !isSolutionDelayed));
                    if (!allowSolutions && Array.isArray(safeFallback.questions)) {
                        safeFallback.questions = sanitizeQuestionsForStudent(safeFallback.questions);
                    }
                    res.status(200).json({ success: true, data: safeFallback });
                    return;
                }
            }
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        const raw = item.toObject ? item.toObject() : { ...item };
        // Security (C-05): Block non-admin access to Draft or Scheduled tests
        if (!isAdmin && (raw.status === 'Draft' || raw.status === 'Scheduled')) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        // Check payment access if test is paid
        const isPaidTest = raw.accessMode === 'paid' || raw.isFree === false;
        if (isPaidTest && !isAdmin) {
            const studentId = requester?._id?.toString() || requester?.id;
            const enrolledCourses = requester?.enrolledCourses || [];
            const hasPurchased = studentId && ((Array.isArray(raw.unlockedStudents) && raw.unlockedStudents.includes(studentId)) ||
                enrolledCourses.some((c) => {
                    const cId = typeof c === 'string' ? c : c?.courseId || c?.id;
                    return cId === raw.id || cId === raw.slug || cId === String(raw._id);
                }));
            if (!hasPurchased) {
                delete raw.unlockedStudents;
                raw.isLocked = true;
                raw.questions = [];
                if (raw.solutionRelease) {
                    raw.solutionRelease = {
                        enabled: Boolean(raw.solutionRelease.enabled),
                        releaseDelayHours: raw.solutionRelease.releaseDelayHours || 24,
                        hasPdf: Boolean(raw.solutionRelease.pdfUrl),
                        hasVideo: Boolean(raw.solutionRelease.videoUrl)
                    };
                }
                res.status(200).json({
                    success: true,
                    data: raw,
                    isLocked: true,
                    message: 'Premium Test Series: Please complete course or test enrollment to access questions.'
                });
                return;
            }
        }
        if (!isAdmin) {
            delete raw.unlockedStudents;
        }
        const isReviewOrResults = Boolean(req.query.includeSolutions === 'true' ||
            req.query.view === 'review' ||
            req.query.view === 'solutions' ||
            req.query.view === 'results');
        const isSolutionDelayed = Boolean(raw.solutionRelease?.enabled && Number(raw.solutionRelease?.releaseDelayHours ?? 24) > 0);
        // Security (C-05): Require a verified SUBMITTED attempt before revealing answer keys / solutions to non-admins
        let studentHasSubmittedAttempt = false;
        let studentHasUnlockedSubmission = false;
        if (!isAdmin && isReviewOrResults) {
            const candidateTestIds = Array.from(new Set([raw.id, raw.slug, String(raw._id)].filter(Boolean)));
            const candidateStudentIds = requester
                ? Array.from(new Set([String(requester._id || ''), String(requester.id || '')].filter(Boolean)))
                : [];
            const requesterEmail = requester?.email ? String(requester.email).trim().toLowerCase() : '';
            const querySubmissionId = typeof req.query.submissionId === 'string' ? req.query.submissionId.trim() : '';
            let latestSub = null;
            // 1. Check authenticated student's latest submitted attempt for this test
            if (candidateStudentIds.length > 0) {
                latestSub = await TestSubmission.findOne({
                    testId: { $in: candidateTestIds },
                    studentId: { $in: candidateStudentIds },
                    status: 'SUBMITTED'
                })
                    .sort({ submittedAt: -1 })
                    .lean()
                    .catch(() => null);
            }
            // 2. Fallback: verify explicit submissionId (only if requester owns it OR it is a guest submission)
            if (!latestSub && querySubmissionId) {
                const subById = await TestSubmission.findOne({
                    submissionId: querySubmissionId,
                    testId: { $in: candidateTestIds },
                    status: 'SUBMITTED'
                })
                    .lean()
                    .catch(() => null);
                if (subById) {
                    const subStudentId = String(subById.studentId || '');
                    const isGuestSub = subStudentId.startsWith('guest-');
                    const ownsById = candidateStudentIds.includes(subStudentId);
                    const ownsByEmail = Boolean(requesterEmail &&
                        subById.studentEmail &&
                        String(subById.studentEmail).trim().toLowerCase() === requesterEmail);
                    if (isGuestSub || ownsById || ownsByEmail) {
                        latestSub = subById;
                    }
                }
            }
            // 3. Fallback: match authenticated student by email if submission was created under a legacy/guest ID
            if (!latestSub && requesterEmail) {
                latestSub = await TestSubmission.findOne({
                    testId: { $in: candidateTestIds },
                    studentEmail: new RegExp(`^${escapeRegex(requesterEmail)}$`, 'i'),
                    status: 'SUBMITTED'
                })
                    .sort({ submittedAt: -1 })
                    .lean()
                    .catch(() => null);
            }
            if (latestSub) {
                studentHasSubmittedAttempt = true;
                if (!isSolutionDelayed) {
                    studentHasUnlockedSubmission = true;
                }
                else {
                    const unlockAt = latestSub.solutionSchedule?.solutionUnlockAt
                        ? new Date(latestSub.solutionSchedule.solutionUnlockAt).getTime()
                        : 0;
                    studentHasUnlockedSubmission =
                        latestSub.solutionSchedule?.enabled === false || Date.now() >= unlockAt;
                }
            }
        }
        const allowFullSolutions = Boolean(isAdmin || studentHasUnlockedSubmission);
        const allowAnswerKeyOnly = Boolean(!allowFullSolutions && studentHasSubmittedAttempt);
        if (!allowFullSolutions && Array.isArray(raw.questions)) {
            raw.questions = allowAnswerKeyOnly
                ? sanitizeSolutionsOnlyForStudent(raw.questions)
                : sanitizeQuestionsForStudent(raw.questions);
            if (raw.solutionRelease) {
                raw.solutionRelease = {
                    enabled: Boolean(raw.solutionRelease.enabled),
                    releaseDelayHours: raw.solutionRelease.releaseDelayHours || 24,
                    hasPdf: Boolean(raw.solutionRelease.pdfUrl),
                    hasVideo: Boolean(raw.solutionRelease.videoUrl)
                };
            }
        }
        res.status(200).json({ success: true, data: raw });
    }
    catch (error) {
        const param = String(req.params.id);
        const fallbackItem = SEED_TEST_SERIES.find((s) => s.id === param || s.slug === param);
        if (fallbackItem) {
            const requesterRole = String(req.user?.role || '').toUpperCase();
            const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY'].includes(requesterRole);
            const safeFallback = { ...fallbackItem };
            const isReviewOrResults = Boolean(req.query.includeSolutions === 'true' ||
                req.query.view === 'review' ||
                req.query.view === 'solutions' ||
                req.query.view === 'results');
            const isSolutionDelayed = Boolean(safeFallback.solutionRelease?.enabled &&
                Number(safeFallback.solutionRelease?.releaseDelayHours ?? 24) > 0);
            const allowSolutions = Boolean(isAdmin ||
                (isReviewOrResults && !isSolutionDelayed));
            if (!allowSolutions && Array.isArray(safeFallback.questions)) {
                safeFallback.questions = sanitizeQuestionsForStudent(safeFallback.questions);
            }
            res.status(200).json({ success: true, data: safeFallback, isFallback: true });
            return;
        }
        res.status(500).json({ success: false, message: error.message });
    }
};
export const createTestSeries = async (req, res) => {
    try {
        const payload = { ...req.body };
        if (!payload.title || !String(payload.title).trim()) {
            res.status(400).json({ success: false, message: 'Test Series title is required' });
            return;
        }
        // Clean up empty or invalid _id so Mongoose doesn't fail on ObjectId casting
        if (payload._id && !String(payload._id).match(/^[0-9a-fA-F]{24}$/)) {
            delete payload._id;
        }
        if (!payload._id) {
            delete payload._id;
        }
        // Normalize difficulty
        if (payload.difficulty) {
            const d = String(payload.difficulty).toLowerCase();
            if (d === 'moderate' || d === 'medium')
                payload.difficulty = 'Medium';
            else if (d === 'challenging' || d === 'hard' || d === 'advanced')
                payload.difficulty = 'Hard';
            else if (d === 'easy')
                payload.difficulty = 'Easy';
        }
        else {
            payload.difficulty = 'Medium';
        }
        // Normalize status enum ('Published' | 'Draft' | 'Scheduled' | 'Archived')
        if (payload.status) {
            const s = String(payload.status).toLowerCase();
            if (s === 'draft')
                payload.status = 'Draft';
            else if (s === 'scheduled')
                payload.status = 'Scheduled';
            else if (s === 'archived')
                payload.status = 'Archived';
            else
                payload.status = 'Published';
        }
        else {
            payload.status = 'Published';
        }
        // Normalize format enum ('Full Mock' | 'Part Test' | 'Chapter Test')
        const rawFormatStr = String(payload.format || '').toLowerCase();
        const rawExamTypeStr = String(payload.examType || '').toLowerCase();
        if (rawFormatStr.includes('part') || rawExamTypeStr.includes('part')) {
            payload.format = 'Part Test';
        }
        else if (rawFormatStr.includes('chapter') || rawExamTypeStr.includes('chapter')) {
            payload.format = 'Chapter Test';
        }
        else {
            payload.format = 'Full Mock';
        }
        // Normalize mode ('Online' | 'Offline' | 'Hybrid' | 'CBT')
        if (payload.mode) {
            const m = String(payload.mode).toLowerCase();
            if (m === 'cbt')
                payload.mode = 'CBT';
            else if (m === 'offline')
                payload.mode = 'Offline';
            else if (m === 'hybrid')
                payload.mode = 'Hybrid';
            else
                payload.mode = 'Online';
        }
        else {
            payload.mode = 'Online';
        }
        // Normalize examType & targetClass (Class 8, 9, 10, 11, 12, Class 11 & 12, Full Length Paper, CBT, Dropper, JEE Advanced, BITSAT, MathSpeed, JEE Main)
        const textCtx = `${payload.title || ''} ${payload.subtitle || ''} ${payload.badgeCode || ''}`.toLowerCase();
        if (rawExamTypeStr.includes('class 11 & 12') || rawExamTypeStr.includes('11&12') || rawExamTypeStr.includes('11 and 12') || textCtx.includes('class 11 & 12') || textCtx.includes('class 11 and 12')) {
            payload.examType = 'Class 11 & 12';
            payload.targetClass = 'Class 11 & 12';
        }
        else if (rawExamTypeStr.includes('full length') || textCtx.includes('full length')) {
            payload.examType = 'Full Length Paper';
            payload.targetClass = 'Full Length Paper';
        }
        else if (rawExamTypeStr === 'cbt' || textCtx.includes('all india cbt') || rawFormatStr === 'cbt') {
            payload.examType = 'CBT';
            payload.targetClass = 'CBT';
        }
        else if (/\b(class\s*10|10th\s*class|class\s*10th|foundation\s*10|grade\s*10)\b/i.test(textCtx) || rawExamTypeStr.includes('class 10') || rawExamTypeStr === 'class10') {
            payload.examType = 'Class 10';
            payload.targetClass = 'Class 10';
        }
        else if (/\b(class\s*9|9th\s*class|class\s*9th|foundation\s*9|grade\s*9)\b/i.test(textCtx) || rawExamTypeStr.includes('class 9') || rawExamTypeStr === 'class9') {
            payload.examType = 'Class 9';
            payload.targetClass = 'Class 9';
        }
        else if (/\b(class\s*8|8th\s*class|class\s*8th|foundation\s*8|grade\s*8)\b/i.test(textCtx) || rawExamTypeStr.includes('class 8') || rawExamTypeStr === 'class8') {
            payload.examType = 'Class 8';
            payload.targetClass = 'Class 8';
        }
        else if (rawExamTypeStr.includes('class 11') || rawExamTypeStr === 'class11') {
            payload.examType = 'Class 11';
            payload.targetClass = 'Class 11';
        }
        else if (rawExamTypeStr.includes('class 12') || rawExamTypeStr === 'class12') {
            payload.examType = 'Class 12';
            payload.targetClass = 'Class 12';
        }
        else if (rawExamTypeStr.includes('dropper')) {
            payload.examType = 'Dropper';
            payload.targetClass = 'Dropper';
        }
        else if (rawExamTypeStr.includes('adv')) {
            payload.examType = 'JEE Advanced';
        }
        else if (rawExamTypeStr.includes('bits')) {
            payload.examType = 'BITSAT';
        }
        else if (rawExamTypeStr.includes('mathspeed') || rawExamTypeStr.includes('speed')) {
            payload.examType = 'MathSpeed';
        }
        else if (payload.examType === 'PartTest') {
            payload.examType = 'PartTest';
        }
        else if (!payload.examType) {
            payload.examType = 'JEE Main';
        }
        // Normalize accessMode & accessLevel
        if (payload.accessMode) {
            payload.accessMode = String(payload.accessMode).toLowerCase() === 'paid' ? 'paid' : 'free';
        }
        if (payload.accessLevel) {
            payload.accessLevel = String(payload.accessLevel).toUpperCase().includes('FREE') ? 'FREE_LEAD_MAGNET' : 'BATCH_INCLUDED';
        }
        // Set badge code
        if (!payload.badgeCode) {
            payload.badgeCode =
                payload.examType === 'Class 8'
                    ? (payload.format === 'Part Test' ? 'PART TEST' : 'CLASS 8')
                    : payload.examType === 'Class 9'
                        ? (payload.format === 'Part Test' ? 'PART TEST' : 'CLASS 9')
                        : payload.examType === 'Class 10'
                            ? (payload.format === 'Part Test' ? 'PART TEST' : 'CLASS 10')
                            : payload.examType === 'Class 11 & 12'
                                ? 'CLASS 11 & 12'
                                : payload.examType === 'Class 11'
                                    ? (payload.format === 'Part Test' ? 'PART TEST' : 'CLASS 11')
                                    : payload.examType === 'Class 12'
                                        ? (payload.format === 'Part Test' ? 'PART TEST' : 'CLASS 12')
                                        : payload.examType === 'Full Length Paper'
                                            ? 'FULL LENGTH'
                                            : payload.examType === 'CBT'
                                                ? 'CBT'
                                                : payload.format === 'Part Test'
                                                    ? 'PART TEST'
                                                    : payload.examType === 'JEE Advanced'
                                                        ? 'JEE ADVANCED'
                                                        : payload.examType === 'BITSAT'
                                                            ? 'BITSAT'
                                                            : payload.examType === 'MathSpeed'
                                                                ? 'MATH SPEED'
                                                                : 'JEE MAIN';
        }
        // Sanitize markingScheme so negative penalties are always stored as positive magnitudes
        if (payload.markingScheme && typeof payload.markingScheme === 'object') {
            const c = Number(payload.markingScheme.correct);
            const inc = Number(payload.markingScheme.incorrect);
            const unatt = Number(payload.markingScheme.unattempted);
            payload.markingScheme = {
                correct: Number.isFinite(c) && c >= 0 ? c : 4,
                incorrect: Number.isFinite(inc) ? Math.abs(inc) : 1,
                unattempted: Number.isFinite(unatt) ? unatt : 0,
                zeroPenaltyNumerical: Boolean(payload.markingScheme.zeroPenaltyNumerical)
            };
        }
        const schemeCorrect = typeof payload.markingScheme?.correct === 'number' && Number.isFinite(payload.markingScheme.correct)
            ? Math.max(0, payload.markingScheme.correct)
            : 4;
        const schemeIncorrect = typeof payload.markingScheme?.incorrect === 'number' && Number.isFinite(payload.markingScheme.incorrect)
            ? Math.abs(payload.markingScheme.incorrect)
            : 1;
        // Normalize questions array with Canonical KaTeX Math
        if (Array.isArray(payload.questions)) {
            payload.questions = payload.questions.map((q, idx) => {
                const rawStatement = q.statement || q.questionText || '';
                const normStatement = rawStatement ? normalizeCanonicalMath(rawStatement) : '';
                const cleanExplanation = q.explanation || q.stepSolution || q.solutionDerivation || '';
                const normExplanation = cleanExplanation ? normalizeCanonicalMath(cleanExplanation) : '';
                const cleanShortcut = q.shortcutTrick || q.dkSirShortcut || '';
                const normShortcut = cleanShortcut ? normalizeCanonicalMath(cleanShortcut) : '';
                const rawSec = String(q.section || '').toUpperCase().trim();
                const cleanSection = rawSec === 'B' || rawSec.includes('SEC B') || rawSec.includes('SECTION B') || q.type === 'NUMERICAL'
                    ? 'B'
                    : 'A';
                const cleanType = q.type || (cleanSection === 'B' ? 'NUMERICAL' : 'SINGLE_CORRECT');
                const rawDiff = String(q.difficulty || 'Medium').toLowerCase();
                const normDiff = rawDiff.includes('easy') ? 'Easy' : rawDiff.includes('hard') ? 'Hard' : 'Medium';
                return {
                    id: q.id || `q-${idx + 1}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
                    questionNumber: q.questionNumber || q.index || idx + 1,
                    subject: q.subject || 'Mathematics',
                    difficulty: normDiff,
                    chapter: q.chapter || q.topicTag || 'General',
                    section: cleanSection,
                    type: cleanType,
                    statement: normStatement,
                    statementBlocks: q.statementBlocks,
                    explanationBlocks: q.explanationBlocks,
                    imageUrl: q.imageUrl,
                    options: Array.isArray(q.options)
                        ? q.options.map((opt, optIdx) => ({
                            id: opt.id || opt.key || String.fromCharCode(65 + optIdx),
                            key: opt.key || opt.id || String.fromCharCode(65 + optIdx),
                            text: typeof opt.text === 'string' ? normalizeOptionMath(opt.text) : (opt.text ? String(opt.text) : ''),
                            imageUrl: opt.imageUrl
                        }))
                        : [],
                    correctAnswer: (() => {
                        const first = (...vals) => {
                            for (const v of vals) {
                                if (v !== undefined && v !== null && String(v).trim() !== '')
                                    return String(v).trim();
                            }
                            return '';
                        };
                        return first(cleanSection === 'B' ? q.numericalAnswer : undefined, q.correctAnswer, q.correctKey, q.correctOption, cleanSection === 'B' ? '' : 'A');
                    })(),
                    numericalAnswer: (() => {
                        if (cleanSection !== 'B')
                            return undefined;
                        for (const v of [q.numericalAnswer, q.correctAnswer, q.correctKey]) {
                            if (v !== undefined && v !== null && String(v).trim() !== '')
                                return String(v).trim();
                        }
                        return undefined;
                    })(),
                    marks: typeof q.marks === 'number' && Number.isFinite(q.marks) && q.marks >= 0 ? q.marks : schemeCorrect,
                    negativeMarks: typeof q.negativeMarks === 'number' && Number.isFinite(q.negativeMarks)
                        ? Math.abs(q.negativeMarks)
                        : schemeIncorrect,
                    formulaKey: q.formulaKey || q.topicTag || '',
                    explanation: normExplanation,
                    shortcutTrick: normShortcut,
                    videoSolutionUrl: q.videoSolutionUrl || '',
                    pdfSolutionUrl: q.pdfSolutionUrl || '',
                    diagramUrl: q.diagramUrl,
                    structuredContent: q.structuredContent,
                    originalSource: q.originalSource,
                    mathValidation: q.mathValidation,
                    isBonus: Boolean(q.isBonus),
                    isCorrection: Boolean(q.isCorrection)
                };
            });
            payload.totalQuestions = payload.questions.length;
            if (!payload.totalMarks || payload.totalMarks === 0) {
                const posMark = payload.markingScheme?.correct || 4;
                payload.totalMarks = payload.questions.length * posMark;
            }
        }
        // Build base slug safely
        let baseSlug = (payload.slug || payload.title || 'test-series')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/(^-|-$)+/g, '');
        if (!baseSlug) {
            baseSlug = `test-${Date.now().toString(36)}`;
        }
        // Check if updating an existing record by explicit MongoDB ID or payload ID
        let existing = null;
        if (payload._id && String(payload._id).match(/^[0-9a-fA-F]{24}$/)) {
            existing = await TestSeries.findById(payload._id);
        }
        else if (payload.id) {
            existing = await TestSeries.findOne({ id: payload.id });
        }
        if (existing) {
            // Ensure slug uniqueness among other documents
            let uniqueSlug = baseSlug;
            let counter = 1;
            while (await TestSeries.exists({ slug: uniqueSlug, _id: { $ne: existing._id } })) {
                uniqueSlug = `${baseSlug}-${counter++}`;
            }
            payload.slug = uniqueSlug;
            const updated = await TestSeries.findByIdAndUpdate(existing._id, payload, {
                returnDocument: 'after',
                runValidators: true
            });
            if (updated) {
                await Promise.all([invalidateTestSeriesCache(), invalidateAnalyticsCache()]);
                broadcastTestSeriesUpdated(updated);
                res.status(200).json({
                    success: true,
                    message: 'Existing Test Series updated successfully in MongoDB',
                    data: updated
                });
                return;
            }
        }
        // Creating a fresh new test series
        // Guarantee unique id
        if (!payload.id || (await TestSeries.exists({ id: payload.id }))) {
            payload.id = `ts-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        }
        // Guarantee unique slug
        let uniqueSlug = baseSlug;
        let counter = 1;
        while (await TestSeries.exists({ slug: uniqueSlug })) {
            uniqueSlug = `${baseSlug}-${counter++}`;
        }
        payload.slug = uniqueSlug;
        // Sequence per exam/class starting cleanly from 1
        if (typeof payload.order !== 'number' || payload.order <= 0) {
            const classExamFilter = payload.targetClass
                ? { targetClass: payload.targetClass }
                : payload.examType
                    ? { examType: payload.examType }
                    : {};
            const maxDoc = await TestSeries.findOne(classExamFilter).sort({ order: -1 }).select('order');
            payload.order = maxDoc?.order && maxDoc.order > 0 ? maxDoc.order + 1 : 1;
        }
        const newTestSeries = await TestSeries.create(payload);
        await Promise.all([invalidateTestSeriesCache(), invalidateAnalyticsCache()]);
        broadcastTestSeriesCreated(newTestSeries);
        res.status(201).json({
            success: true,
            message: 'Test Series created, saved to MongoDB and broadcast live via WebSocket',
            data: newTestSeries
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[createTestSeries Error]');
        res.status(500).json({ success: false, message: error.message || 'Database error creating test series' });
    }
};
export const updateTestSeries = async (req, res) => {
    try {
        const param = String(req.params.id);
        const updates = { ...req.body };
        // Normalize difficulty
        if (updates.difficulty) {
            const d = String(updates.difficulty).toLowerCase();
            if (d === 'moderate' || d === 'medium')
                updates.difficulty = 'Medium';
            else if (d === 'challenging' || d === 'hard' || d === 'advanced')
                updates.difficulty = 'Hard';
            else if (d === 'easy')
                updates.difficulty = 'Easy';
        }
        // Normalize status enum ('Published' | 'Draft' | 'Scheduled' | 'Archived')
        if (updates.status) {
            const s = String(updates.status).toLowerCase();
            if (s === 'draft')
                updates.status = 'Draft';
            else if (s === 'scheduled')
                updates.status = 'Scheduled';
            else if (s === 'archived')
                updates.status = 'Archived';
            else
                updates.status = 'Published';
        }
        // Normalize format enum ('Full Mock' | 'Part Test' | 'Chapter Test')
        const rawUpF = updates.format ? String(updates.format).toLowerCase() : '';
        const rawUpEt = updates.examType ? String(updates.examType).toLowerCase() : '';
        if (rawUpF.includes('part') || rawUpEt.includes('part')) {
            updates.format = 'Part Test';
        }
        else if (rawUpF.includes('chapter') || rawUpEt.includes('chapter')) {
            updates.format = 'Chapter Test';
        }
        else if (updates.format) {
            updates.format = 'Full Mock';
        }
        // Normalize mode ('Online' | 'Offline' | 'Hybrid' | 'CBT')
        if (updates.mode) {
            const m = String(updates.mode).toLowerCase();
            if (m === 'cbt')
                updates.mode = 'CBT';
            else if (m === 'offline')
                updates.mode = 'Offline';
            else if (m === 'hybrid')
                updates.mode = 'Hybrid';
            else
                updates.mode = 'Online';
        }
        // Normalize examType (Class 8, 9, 10, 11, 12, Class 11 & 12, Full Length Paper, CBT, Dropper, JEE Advanced, BITSAT, MathSpeed, JEE Main)
        if (updates.examType || updates.title || updates.subtitle || updates.targetClass) {
            const upCtx = `${updates.title || ''} ${updates.subtitle || ''} ${updates.badgeCode || ''}`.toLowerCase();
            if (rawUpEt.includes('class 11 & 12') || rawUpEt.includes('11&12') || rawUpEt.includes('11 and 12') || upCtx.includes('class 11 & 12') || upCtx.includes('class 11 and 12')) {
                updates.examType = 'Class 11 & 12';
                updates.targetClass = 'Class 11 & 12';
            }
            else if (rawUpEt.includes('full length') || upCtx.includes('full length')) {
                updates.examType = 'Full Length Paper';
                updates.targetClass = 'Full Length Paper';
            }
            else if (rawUpEt === 'cbt' || upCtx.includes('all india cbt') || rawUpF === 'cbt') {
                updates.examType = 'CBT';
                updates.targetClass = 'CBT';
            }
            else if (/\b(class\s*10|10th\s*class|class\s*10th|foundation\s*10|grade\s*10)\b/i.test(upCtx) || rawUpEt.includes('class 10') || rawUpEt === 'class10') {
                updates.examType = 'Class 10';
                updates.targetClass = 'Class 10';
            }
            else if (/\b(class\s*9|9th\s*class|class\s*9th|foundation\s*9|grade\s*9)\b/i.test(upCtx) || rawUpEt.includes('class 9') || rawUpEt === 'class9') {
                updates.examType = 'Class 9';
                updates.targetClass = 'Class 9';
            }
            else if (/\b(class\s*8|8th\s*class|class\s*8th|foundation\s*8|grade\s*8)\b/i.test(upCtx) || rawUpEt.includes('class 8') || rawUpEt === 'class8') {
                updates.examType = 'Class 8';
                updates.targetClass = 'Class 8';
            }
            else if (rawUpEt.includes('class 11') || rawUpEt === 'class11') {
                updates.examType = 'Class 11';
                updates.targetClass = 'Class 11';
            }
            else if (rawUpEt.includes('class 12') || rawUpEt === 'class12') {
                updates.examType = 'Class 12';
                updates.targetClass = 'Class 12';
            }
            else if (rawUpEt.includes('dropper')) {
                updates.examType = 'Dropper';
                updates.targetClass = 'Dropper';
            }
            else if (rawUpEt.includes('adv')) {
                updates.examType = 'JEE Advanced';
            }
            else if (rawUpEt.includes('bits')) {
                updates.examType = 'BITSAT';
            }
            else if (rawUpEt.includes('mathspeed') || rawUpEt.includes('speed')) {
                updates.examType = 'MathSpeed';
            }
            else if (updates.examType === 'PartTest') {
                updates.examType = 'PartTest';
            }
        }
        // Badge code
        if (!updates.badgeCode && (updates.examType || updates.format)) {
            updates.badgeCode =
                updates.examType === 'Class 8'
                    ? (updates.format === 'Part Test' ? 'PART TEST' : 'CLASS 8')
                    : updates.examType === 'Class 9'
                        ? (updates.format === 'Part Test' ? 'PART TEST' : 'CLASS 9')
                        : updates.examType === 'Class 10'
                            ? (updates.format === 'Part Test' ? 'PART TEST' : 'CLASS 10')
                            : updates.examType === 'Class 11 & 12'
                                ? 'CLASS 11 & 12'
                                : updates.examType === 'Class 11'
                                    ? (updates.format === 'Part Test' ? 'PART TEST' : 'CLASS 11')
                                    : updates.examType === 'Class 12'
                                        ? (updates.format === 'Part Test' ? 'PART TEST' : 'CLASS 12')
                                        : updates.examType === 'Full Length Paper'
                                            ? 'FULL LENGTH'
                                            : updates.examType === 'CBT'
                                                ? 'CBT'
                                                : updates.format === 'Part Test'
                                                    ? 'PART TEST'
                                                    : updates.examType === 'JEE Advanced'
                                                        ? 'JEE ADVANCED'
                                                        : updates.examType === 'BITSAT'
                                                            ? 'BITSAT'
                                                            : updates.examType === 'MathSpeed'
                                                                ? 'MATH SPEED'
                                                                : 'JEE MAIN';
        }
        // Normalize accessMode & accessLevel
        if (updates.accessMode) {
            updates.accessMode = String(updates.accessMode).toLowerCase() === 'paid' ? 'paid' : 'free';
        }
        if (updates.accessLevel) {
            updates.accessLevel = String(updates.accessLevel).toUpperCase().includes('FREE') ? 'FREE_LEAD_MAGNET' : 'BATCH_INCLUDED';
        }
        // Sanitize markingScheme if updated
        if (updates.markingScheme && typeof updates.markingScheme === 'object') {
            const c = Number(updates.markingScheme.correct);
            const inc = Number(updates.markingScheme.incorrect);
            const unatt = Number(updates.markingScheme.unattempted);
            updates.markingScheme = {
                correct: Number.isFinite(c) && c >= 0 ? c : 4,
                incorrect: Number.isFinite(inc) ? Math.abs(inc) : 1,
                unattempted: Number.isFinite(unatt) ? unatt : 0,
                zeroPenaltyNumerical: Boolean(updates.markingScheme.zeroPenaltyNumerical)
            };
        }
        const updateSchemeCorrect = typeof updates.markingScheme?.correct === 'number' && Number.isFinite(updates.markingScheme.correct)
            ? Math.max(0, updates.markingScheme.correct)
            : 4;
        const updateSchemeIncorrect = typeof updates.markingScheme?.incorrect === 'number' && Number.isFinite(updates.markingScheme.incorrect)
            ? Math.abs(updates.markingScheme.incorrect)
            : 1;
        // Normalize questions array if updated
        if (Array.isArray(updates.questions)) {
            updates.questions = updates.questions.map((q, idx) => {
                const rawStatement = q.statement || q.questionText || '';
                const normStatement = rawStatement ? normalizeCanonicalMath(rawStatement) : '';
                const cleanExplanation = q.explanation || q.stepSolution || q.solutionDerivation || '';
                const normExplanation = cleanExplanation ? normalizeCanonicalMath(cleanExplanation) : '';
                const cleanShortcut = q.shortcutTrick || q.dkSirShortcut || '';
                const normShortcut = cleanShortcut ? normalizeCanonicalMath(cleanShortcut) : '';
                const rawSec = String(q.section || '').toUpperCase().trim();
                const cleanSection = rawSec === 'B' || rawSec.includes('SEC B') || rawSec.includes('SECTION B') || q.type === 'NUMERICAL'
                    ? 'B'
                    : 'A';
                const cleanType = q.type || (cleanSection === 'B' ? 'NUMERICAL' : 'SINGLE_CORRECT');
                const rawDiff = String(q.difficulty || 'Medium').toLowerCase();
                const normDiff = rawDiff.includes('easy') ? 'Easy' : rawDiff.includes('hard') ? 'Hard' : 'Medium';
                return {
                    id: q.id || `q-${idx + 1}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
                    questionNumber: q.questionNumber || q.index || idx + 1,
                    subject: q.subject || 'Mathematics',
                    difficulty: normDiff,
                    chapter: q.chapter || q.topicTag || 'General',
                    section: cleanSection,
                    type: cleanType,
                    statement: normStatement,
                    statementBlocks: q.statementBlocks,
                    explanationBlocks: q.explanationBlocks,
                    imageUrl: q.imageUrl,
                    options: Array.isArray(q.options)
                        ? q.options.map((opt, optIdx) => ({
                            id: opt.id || opt.key || String.fromCharCode(65 + optIdx),
                            key: opt.key || opt.id || String.fromCharCode(65 + optIdx),
                            text: typeof opt.text === 'string' ? normalizeOptionMath(opt.text) : (opt.text ? String(opt.text) : ''),
                            imageUrl: opt.imageUrl
                        }))
                        : [],
                    correctAnswer: (() => {
                        const first = (...vals) => {
                            for (const v of vals) {
                                if (v !== undefined && v !== null && String(v).trim() !== '')
                                    return String(v).trim();
                            }
                            return '';
                        };
                        return first(cleanSection === 'B' ? q.numericalAnswer : undefined, q.correctAnswer, q.correctKey, q.correctOption, cleanSection === 'B' ? '' : 'A');
                    })(),
                    numericalAnswer: (() => {
                        if (cleanSection !== 'B')
                            return undefined;
                        for (const v of [q.numericalAnswer, q.correctAnswer, q.correctKey]) {
                            if (v !== undefined && v !== null && String(v).trim() !== '')
                                return String(v).trim();
                        }
                        return undefined;
                    })(),
                    marks: typeof q.marks === 'number' && Number.isFinite(q.marks) && q.marks >= 0 ? q.marks : updateSchemeCorrect,
                    negativeMarks: typeof q.negativeMarks === 'number' && Number.isFinite(q.negativeMarks)
                        ? Math.abs(q.negativeMarks)
                        : updateSchemeIncorrect,
                    formulaKey: q.formulaKey || q.topicTag || '',
                    explanation: normExplanation,
                    shortcutTrick: normShortcut,
                    videoSolutionUrl: q.videoSolutionUrl || '',
                    pdfSolutionUrl: q.pdfSolutionUrl || '',
                    diagramUrl: q.diagramUrl,
                    structuredContent: q.structuredContent,
                    originalSource: q.originalSource,
                    mathValidation: q.mathValidation,
                    isBonus: Boolean(q.isBonus),
                    isCorrection: Boolean(q.isCorrection)
                };
            });
            updates.totalQuestions = updates.questions.length;
        }
        // Strip reserved / immutable keys
        delete updates._id;
        delete updates.createdAt;
        delete updates.updatedAt;
        const cleanParam = param.replace(/^\//, '');
        const queryConditions = [
            { id: param },
            { id: cleanParam },
            { id: `ts-${cleanParam}` },
            { slug: param },
            { slug: cleanParam },
            { slug: `/${cleanParam}` },
            { slug: `/${param}` },
            { title: param },
            { title: cleanParam }
        ];
        if (/^[0-9a-fA-F]{24}$/.test(param)) {
            queryConditions.push({ _id: new mongoose.Types.ObjectId(param) });
        }
        if (updates.id && updates.id !== param) {
            queryConditions.push({ id: updates.id });
        }
        let existing = await TestSeries.findOne({ $or: queryConditions });
        // Ensure slug uniqueness
        if (updates.slug || updates.title) {
            let baseSlug = String(updates.slug || updates.title)
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/(^-|-$)+/g, '');
            if (!baseSlug)
                baseSlug = `test-${Date.now().toString(36)}`;
            let uniqueSlug = baseSlug;
            let counter = 1;
            const excludeFilter = existing ? { _id: { $ne: existing._id } } : {};
            while (await TestSeries.exists({
                $and: [{ $or: [{ slug: uniqueSlug }, { slug: `/${uniqueSlug}` }] }, excludeFilter]
            })) {
                uniqueSlug = `${baseSlug}-${counter++}`;
            }
            updates.slug = uniqueSlug;
        }
        let updated;
        if (existing) {
            updated = await TestSeries.findByIdAndUpdate(existing._id, { $set: updates }, { returnDocument: 'after', runValidators: false });
        }
        else {
            // If document was not yet in MongoDB (e.g. from seed fallback), upsert/create it seamlessly
            const fallbackItem = SEED_TEST_SERIES.find((s) => s.id === param || s.id === cleanParam || s.slug === param || s.slug === cleanParam || s.title === param);
            const docPayload = {
                ...(fallbackItem || {}),
                ...updates,
                id: updates.id || fallbackItem?.id || (param.startsWith('ts-') ? param : `ts-${cleanParam}`),
                status: updates.status || 'Published'
            };
            delete docPayload._id;
            updated = await TestSeries.create(docPayload);
        }
        if (!updated) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        await Promise.all([invalidateTestSeriesCache(), invalidateAnalyticsCache()]);
        broadcastTestSeriesUpdated(updated);
        res.status(200).json({
            success: true,
            message: 'Test Series updated successfully in MongoDB',
            data: updated
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[updateTestSeries Error]');
        res.status(500).json({ success: false, message: error.message || 'Database error updating test series' });
    }
};
export const deleteTestSeries = async (req, res) => {
    try {
        const param = String(req.params.id);
        const cleanParam = param.replace(/^\//, '');
        const queryConditions = [
            { id: param },
            { id: cleanParam },
            { slug: param },
            { slug: cleanParam },
            { slug: `/${cleanParam}` },
            { title: param },
            { title: cleanParam }
        ];
        if (/^[0-9a-fA-F]{24}$/.test(cleanParam)) {
            queryConditions.push({ _id: cleanParam });
        }
        const slugified = cleanParam.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
        if (slugified) {
            queryConditions.push({ slug: slugified });
            queryConditions.push({ slug: `/${slugified}` });
        }
        const deleted = await TestSeries.findOneAndDelete({ $or: queryConditions });
        // Blacklist permanently in CMSConfig so seeds or cache never resurrect it
        const toBlacklist = [param, cleanParam];
        if (deleted?.id)
            toBlacklist.push(deleted.id);
        if (deleted?._id)
            toBlacklist.push(String(deleted._id));
        if (deleted?.slug) {
            toBlacklist.push(deleted.slug);
            toBlacklist.push(deleted.slug.replace(/^\//, ''));
        }
        if (deleted?.title)
            toBlacklist.push(deleted.title);
        if (slugified)
            toBlacklist.push(slugified);
        try {
            const existingDeleted = await CMSConfig.findOne({ key: 'deleted_test_series_ids' });
            if (!existingDeleted) {
                await CMSConfig.create({
                    key: 'deleted_test_series_ids',
                    data: toBlacklist,
                    updatedBy: req.user?.email || 'Admin'
                });
            }
            else {
                const merged = Array.from(new Set([...(existingDeleted.data || []), ...toBlacklist]));
                existingDeleted.data = merged;
                await existingDeleted.save();
            }
        }
        catch (cmsErr) {
            logger.warn({ err: cmsErr?.message || cmsErr }, '[deleteTestSeries] CMSConfig blacklist warning');
        }
        const deletedId = deleted?.id || param;
        await Promise.all([invalidateTestSeriesCache(), invalidateAnalyticsCache()]);
        broadcastTestSeriesDeleted(deletedId);
        if (deleted?._id && String(deleted._id) !== deletedId)
            broadcastTestSeriesDeleted(String(deleted._id));
        if (deleted?.slug && deleted.slug !== deletedId)
            broadcastTestSeriesDeleted(deleted.slug);
        res.status(200).json({
            success: true,
            message: 'Test Series deleted successfully',
            id: deletedId
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Student Test Submission with Individual Automated Solution Scheduling
 * Formula: solutionUnlockAt = submittedAt (Server Timestamp) + releaseDelayHours
 */
export const submitTestSeries = async (req, res) => {
    try {
        const id = String(req.params.id);
        const { responses, timeSpentSeconds, clientSubmissionId } = req.body;
        const test = await TestSeries.findOne({
            $or: [{ id }, { slug: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
        });
        if (!test) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        // Enforce paid test access control on submission
        const isPaidTest = test.accessMode === 'paid' || test.isFree === false;
        const reqRoleUpper = String(req.user?.role || '').toUpperCase();
        const isAdminSubmitter = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY'].includes(reqRoleUpper);
        if (isPaidTest && !isAdminSubmitter) {
            const uid = req.user?._id?.toString() || req.user?.id;
            const enrolledCourses = req.user?.enrolledCourses || [];
            const hasPurchased = Boolean(uid &&
                ((Array.isArray(test.unlockedStudents) && test.unlockedStudents.includes(uid)) ||
                    enrolledCourses.some((c) => {
                        const cId = typeof c === 'string' ? c : c?.courseId || c?.id || String(c);
                        return cId === test.id || cId === test.slug || cId === String(test._id);
                    })));
            if (!hasPurchased) {
                res.status(403).json({
                    success: false,
                    message: 'Access denied: Please enroll in or unlock this premium test series before submitting.'
                });
                return;
            }
        }
        const authedStudentId = req.user?._id?.toString() || req.user?.id;
        const studentId = authedStudentId || `guest-${crypto.randomBytes(8).toString('hex')}`;
        const studentEmail = req.user?.email || req.body.studentEmail || '';
        const studentName = req.user?.name || req.body.studentName || 'Student';
        // Prevent duplicate schedules for the same submission (H-07: verify ownership before returning existing submission)
        if (clientSubmissionId) {
            const existingSub = await TestSubmission.findOne({ submissionId: String(clientSubmissionId) });
            if (existingSub) {
                const submitterRole = String(req.user?.role || '').toUpperCase();
                const isSubmitterAdmin = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY', 'DIRECTOR'].includes(submitterRole);
                const isExistingOwner = Boolean(authedStudentId && String(existingSub.studentId) === String(authedStudentId));
                if (!isSubmitterAdmin && !isExistingOwner) {
                    res.status(403).json({
                        success: false,
                        message: 'Access denied: You are not authorized to access this submission.'
                    });
                    return;
                }
                const existingUnlocked = !existingSub.solutionSchedule?.enabled ||
                    new Date().getTime() >= new Date(existingSub.solutionSchedule.solutionUnlockAt).getTime();
                res.status(200).json({
                    success: true,
                    message: 'Existing submission retrieved',
                    data: {
                        submissionId: existingSub.submissionId,
                        testId: existingSub.testId,
                        score: existingSub.score,
                        totalMarks: existingSub.totalMarks,
                        accuracy: existingSub.accuracy,
                        correctCount: existingSub.correctCount,
                        incorrectCount: existingSub.incorrectCount,
                        unattemptedCount: existingSub.unattemptedCount,
                        submittedAt: existingSub.submittedAt,
                        solutionSchedule: {
                            enabled: existingSub.solutionSchedule.enabled,
                            releaseDelayHours: existingSub.solutionSchedule.releaseDelayHours,
                            solutionUnlockAt: existingSub.solutionSchedule.solutionUnlockAt,
                            isUnlocked: existingUnlocked,
                            hasPdf: Boolean(existingSub.solutionSchedule.pdfSolutionUrl),
                            hasVideo: Boolean(existingSub.solutionSchedule.videoSolutionUrl)
                        },
                        questions: existingUnlocked ? test.questions : sanitizeSolutionsOnlyForStudent(test.questions)
                    }
                });
                return;
            }
        }
        // Evaluate responses against official test questions
        const rawMarkingCorrect = Number(test.markingScheme?.correct);
        const markingCorrect = Number.isFinite(rawMarkingCorrect) && rawMarkingCorrect >= 0 ? rawMarkingCorrect : 4;
        const rawMarkingIncorrect = Number(test.markingScheme?.incorrect);
        const markingIncorrect = Number.isFinite(rawMarkingIncorrect)
            ? Math.abs(rawMarkingIncorrect)
            : 1;
        const allowZeroSecB = Boolean(test.markingScheme?.zeroPenaltyNumerical);
        let correctCount = 0;
        let incorrectCount = 0;
        let unattemptedCount = 0;
        let totalScore = 0;
        (test.questions || []).forEach((q) => {
            const qId = q.id || String(q._id);
            const resp = responses?.[qId] ?? responses?.[String(q._id)];
            const numValStr = String(resp?.numericalValue ?? '').trim();
            const selOptStr = String(resp?.selectedOption ?? '').trim();
            const isAnswered = Boolean(numValStr || selOptStr);
            const qMarks = typeof q.marks === 'number' && Number.isFinite(q.marks) && q.marks >= 0
                ? q.marks
                : markingCorrect;
            const isNum = q.type === 'NUMERICAL' || q.section === 'B' || (!q.options || q.options.length === 0);
            const rawQPenalty = typeof q.negativeMarks === 'number' && Number.isFinite(q.negativeMarks)
                ? Math.abs(q.negativeMarks)
                : markingIncorrect;
            const qPenalty = rawQPenalty === 0 && markingIncorrect > 0 && isNum && !allowZeroSecB
                ? markingIncorrect
                : rawQPenalty;
            if (q.isBonus) {
                correctCount += 1;
                totalScore += qMarks;
            }
            else if (!resp || !isAnswered) {
                unattemptedCount += 1;
            }
            else {
                let isCorrect = false;
                const normalizeStr = (val) => String(val ?? '')
                    .trim()
                    .toUpperCase()
                    .replace(/^[(\[]?([A-D])[)\]\.\:]?$/, '$1');
                if (isNum) {
                    const studentVal = (numValStr || selOptStr).replace(/,/g, '').trim();
                    const rawCorrect = [q.numericalAnswer, q.correctAnswer, q.correctKey].find((v) => v !== undefined && v !== null && String(v).trim() !== '');
                    const correctVal = rawCorrect !== undefined ? String(rawCorrect).replace(/,/g, '').trim() : '';
                    if (studentVal !== '' && correctVal !== '' && !isNaN(Number(studentVal)) && !isNaN(Number(correctVal))) {
                        isCorrect = Math.abs(Number(studentVal) - Number(correctVal)) < 0.001;
                    }
                    else {
                        isCorrect = Boolean(studentVal && correctVal && studentVal.toLowerCase() === correctVal.toLowerCase());
                    }
                }
                else {
                    const studentChoice = normalizeStr(selOptStr || numValStr);
                    const officialCorrect = normalizeStr(q.correctAnswer || q.correctKey || q.correctOption);
                    isCorrect = Boolean(studentChoice &&
                        officialCorrect &&
                        (studentChoice === officialCorrect ||
                            (Array.isArray(q.options) &&
                                q.options.some((opt) => {
                                    const oId = normalizeStr(opt.id ?? opt.key);
                                    const oText = normalizeStr(opt.text);
                                    return ((studentChoice === oId || studentChoice === oText) &&
                                        (officialCorrect === oId || officialCorrect === oText));
                                }))));
                }
                if (isCorrect) {
                    correctCount += 1;
                    totalScore += qMarks;
                }
                else {
                    incorrectCount += 1;
                    totalScore -= qPenalty;
                }
            }
        });
        totalScore = Math.round(totalScore * 100) / 100;
        if (Object.is(totalScore, -0))
            totalScore = 0;
        const attemptedCount = correctCount + incorrectCount;
        const accuracy = attemptedCount > 0 ? Math.round((correctCount / attemptedCount) * 100) : 0;
        const computedMaxMarks = (test.questions || []).reduce((sum, q) => sum + (typeof q.marks === 'number' ? q.marks : markingCorrect), 0);
        const configuredTotalMarks = typeof test.totalMarks === 'number' && test.totalMarks > 0 ? test.totalMarks : 0;
        const totalMarks = configuredTotalMarks || (computedMaxMarks > 0 ? computedMaxMarks : 300);
        // Calculate strict server timestamps for student-specific unlock
        const submittedAt = new Date(); // SERVER TIMESTAMP (Never test start or test creation time)
        const isReleaseScheduleEnabled = Boolean(test.solutionRelease?.enabled);
        const configuredDelay = Number(test.solutionRelease?.releaseDelayHours);
        const delayHours = isReleaseScheduleEnabled ? (!isNaN(configuredDelay) ? configuredDelay : 24) : 0;
        const solutionUnlockAt = (isReleaseScheduleEnabled && delayHours > 0)
            ? new Date(submittedAt.getTime() + delayHours * 60 * 60 * 1000)
            : submittedAt;
        const isUnlockedNow = !isReleaseScheduleEnabled || delayHours === 0 || submittedAt.getTime() >= solutionUnlockAt.getTime();
        const releaseStatus = isUnlockedNow ? 'UNLOCKED' : 'SCHEDULED';
        const submissionId = clientSubmissionId || `sub-${Date.now()}-${crypto.randomBytes(10).toString('hex')}`;
        // Derive server-authoritative elapsed time from existing IN_PROGRESS draft when present
        let authoritativeTimeSpent = Math.max(0, Number(timeSpentSeconds) || 0);
        const maxDurationSec = Math.max(60, (Number(test.durationMinutes) || 180) * 60);
        const progressKeyForSubmit = authedStudentId ? `progress_${test.id}_${authedStudentId}` : null;
        let startedAtFromDraft;
        if (progressKeyForSubmit) {
            const existingDraftForSubmit = await TestSubmission.findOne({ submissionId: progressKeyForSubmit })
                .select('startedAt createdAt')
                .lean()
                .catch(() => null);
            if (existingDraftForSubmit) {
                startedAtFromDraft = existingDraftForSubmit.startedAt || existingDraftForSubmit.createdAt;
                if (startedAtFromDraft) {
                    const serverElapsed = Math.max(0, Math.floor((submittedAt.getTime() - new Date(startedAtFromDraft).getTime()) / 1000));
                    authoritativeTimeSpent = Math.min(maxDurationSec, Math.max(authoritativeTimeSpent, serverElapsed));
                }
            }
        }
        authoritativeTimeSpent = Math.min(maxDurationSec, authoritativeTimeSpent);
        let newSubmission;
        try {
            newSubmission = await TestSubmission.create({
                submissionId,
                testId: test.id,
                studentId: String(studentId),
                studentEmail,
                studentName,
                ...(startedAtFromDraft ? { startedAt: startedAtFromDraft } : {}),
                submittedAt,
                timeSpentSeconds: authoritativeTimeSpent,
                score: totalScore,
                totalMarks,
                accuracy,
                correctCount,
                incorrectCount,
                unattemptedCount,
                responses: responses || {},
                status: 'SUBMITTED',
                solutionSchedule: {
                    enabled: isReleaseScheduleEnabled,
                    pdfSolutionUrl: test.solutionRelease?.pdfUrl || '',
                    videoSolutionUrl: test.solutionRelease?.videoUrl || '',
                    releaseDelayHours: delayHours,
                    solutionUnlockAt,
                    releaseStatus
                }
            });
            // Clear authenticated student's in-progress autosaved draft upon finalized submission (H-07)
            if (progressKeyForSubmit) {
                await TestSubmission.deleteOne({ submissionId: progressKeyForSubmit }).catch(() => { });
            }
        }
        catch (createErr) {
            // Graceful concurrency catch: if another request created this submissionId milliseconds ago, verify ownership and return it idempotently
            if (createErr?.code === 11000 || createErr?.name === 'MongoServerError') {
                const existingSub = await TestSubmission.findOne({ submissionId });
                if (existingSub) {
                    const submitterRole = String(req.user?.role || '').toUpperCase();
                    const isSubmitterAdmin = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY', 'DIRECTOR'].includes(submitterRole);
                    const isExistingOwner = Boolean(authedStudentId && String(existingSub.studentId) === String(authedStudentId));
                    const isGuestSub = String(existingSub.studentId || '').startsWith('guest-');
                    if (!isSubmitterAdmin && !isExistingOwner && !isGuestSub) {
                        res.status(403).json({
                            success: false,
                            message: 'Access denied: You are not authorized to access this submission.'
                        });
                        return;
                    }
                    const existingUnlocked = !existingSub.solutionSchedule?.enabled ||
                        new Date().getTime() >= new Date(existingSub.solutionSchedule.solutionUnlockAt).getTime();
                    res.status(200).json({
                        success: true,
                        message: 'Existing submission retrieved',
                        data: {
                            submissionId: existingSub.submissionId,
                            testId: existingSub.testId,
                            score: existingSub.score,
                            totalMarks: existingSub.totalMarks,
                            accuracy: existingSub.accuracy,
                            correctCount: existingSub.correctCount,
                            incorrectCount: existingSub.incorrectCount,
                            unattemptedCount: existingSub.unattemptedCount,
                            submittedAt: existingSub.submittedAt,
                            solutionSchedule: {
                                enabled: existingSub.solutionSchedule.enabled,
                                releaseDelayHours: existingSub.solutionSchedule.releaseDelayHours,
                                solutionUnlockAt: existingSub.solutionSchedule.solutionUnlockAt,
                                isUnlocked: existingUnlocked,
                                hasPdf: Boolean(existingSub.solutionSchedule.pdfSolutionUrl),
                                hasVideo: Boolean(existingSub.solutionSchedule.videoSolutionUrl)
                            },
                            questions: existingUnlocked ? test.questions : sanitizeSolutionsOnlyForStudent(test.questions)
                        }
                    });
                    return;
                }
            }
            throw createErr;
        }
        // Increment attempts count on test
        await TestSeries.updateOne({ id: test.id }, { $inc: { attemptsCount: 1 } }).catch(() => { });
        // Return immediate scoring results & scheduling status (Never leak answers/solutions when locked!)
        res.status(201).json({
            success: true,
            message: 'Test submitted and scheduled successfully',
            data: {
                submissionId: newSubmission.submissionId,
                testId: newSubmission.testId,
                score: newSubmission.score,
                totalMarks: newSubmission.totalMarks,
                accuracy: newSubmission.accuracy,
                correctCount: newSubmission.correctCount,
                incorrectCount: newSubmission.incorrectCount,
                unattemptedCount: newSubmission.unattemptedCount,
                submittedAt: newSubmission.submittedAt,
                solutionSchedule: {
                    enabled: isReleaseScheduleEnabled,
                    releaseDelayHours: delayHours,
                    solutionUnlockAt: newSubmission.solutionSchedule.solutionUnlockAt,
                    isUnlocked: isUnlockedNow,
                    hasPdf: Boolean(test.solutionRelease?.pdfUrl || newSubmission.solutionSchedule.pdfSolutionUrl),
                    hasVideo: Boolean(test.solutionRelease?.videoUrl || newSubmission.solutionSchedule.videoSolutionUrl)
                },
                questions: isUnlockedNow ? test.questions : sanitizeSolutionsOnlyForStudent(test.questions)
            }
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[submitTestSeries Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Autosave student test progress periodically (responses, timeSpentSeconds).
 * Enables resilient state restoration across browser reloads or network drops.
 */
export const autosaveTestProgress = async (req, res) => {
    try {
        const id = String(req.params.id);
        const { responses, timeSpentSeconds, clientSubmissionId, clientTimestamp } = req.body;
        const test = await TestSeries.findOne({
            $or: [{ id }, { slug: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
        })
            .select('id slug _id status durationMinutes schedule')
            .lean();
        if (!test) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        const reqRole = String(req.user?.role || '').toUpperCase();
        const isAdminUser = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER'].includes(reqRole);
        if (!isAdminUser && (test.status === 'Draft' || test.status === 'Scheduled')) {
            res.status(403).json({ success: false, message: 'This test is not currently open for attempts.' });
            return;
        }
        let studentId;
        if (req.user) {
            const authId = String(req.user._id || req.user.id);
            if (req.body.studentId && String(req.body.studentId) !== authId) {
                if (!isAdminUser) {
                    res.status(403).json({
                        success: false,
                        message: 'Forbidden: You cannot autosave progress for another student account.'
                    });
                    return;
                }
                studentId = String(req.body.studentId);
            }
            else {
                studentId = authId;
            }
        }
        else {
            const candidateGuestId = String(req.body.studentId || '');
            if (!candidateGuestId.startsWith('guest-')) {
                res.status(401).json({
                    success: false,
                    message: 'Authentication required. Non-guest progress requires a valid login session.'
                });
                return;
            }
            studentId = candidateGuestId;
        }
        const progressKey = `progress_${test.id}_${studentId}`;
        // 1. Guard against autosaving if this attempt or exam was already finalized
        const finalizedQuery = clientSubmissionId
            ? { submissionId: clientSubmissionId, status: 'SUBMITTED' }
            : { testId: test.id, studentId: String(studentId), status: 'SUBMITTED' };
        const finalizedSameAttempt = await TestSubmission.findOne(finalizedQuery)
            .select('submissionId submittedAt')
            .lean();
        if (finalizedSameAttempt) {
            res.status(409).json({
                success: false,
                message: 'Exam has already been finalized and submitted. Autosave rejected.',
                data: {
                    submissionId: finalizedSameAttempt.submissionId,
                    submittedAt: finalizedSameAttempt.submittedAt
                }
            });
            return;
        }
        // 2. Atomic out-of-order jitter guard directly in the MongoDB filter (eliminates TOCTOU overwrites)
        const incomingTimestamp = Number(clientTimestamp) || Date.now();
        const nowDate = new Date();
        const durationMs = Math.max(1, Number(test.durationMinutes) || 180) * 60 * 1000;
        const defaultExpiresAt = new Date(nowDate.getTime() + durationMs);
        let updated;
        try {
            updated = await TestSubmission.findOneAndUpdate({
                submissionId: progressKey,
                $or: [
                    { clientTimestamp: { $exists: false } },
                    { clientTimestamp: { $lte: incomingTimestamp } }
                ]
            }, {
                $setOnInsert: {
                    startedAt: nowDate,
                    expiresAt: defaultExpiresAt
                },
                $set: {
                    testId: test.id,
                    studentId: String(studentId),
                    studentEmail: req.user?.email || req.body.studentEmail || '',
                    studentName: req.user?.name || req.body.studentName || 'Student',
                    timeSpentSeconds: Math.max(0, Number(timeSpentSeconds) || 0),
                    responses: responses || {},
                    clientTimestamp: incomingTimestamp,
                    lastSavedAt: nowDate,
                    status: 'IN_PROGRESS',
                    solutionSchedule: {
                        enabled: false,
                        releaseDelayHours: 24,
                        solutionUnlockAt: new Date(nowDate.getTime() + 24 * 3600 * 1000),
                        releaseStatus: 'DISABLED'
                    }
                },
                $inc: { attemptVersion: 1 }
            }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
        }
        catch (upsertErr) {
            // E11000 happens when a document with submissionId=progressKey already exists with a NEWER clientTimestamp
            if (upsertErr?.code === 11000) {
                const existingDraft = await TestSubmission.findOne({ submissionId: progressKey })
                    .select('submissionId testId attemptVersion lastSavedAt startedAt expiresAt')
                    .lean();
                res.status(200).json({
                    success: true,
                    ignored: true,
                    message: 'Newer progress already recorded; ignoring delayed out-of-order packet',
                    data: existingDraft
                        ? {
                            submissionId: existingDraft.submissionId,
                            testId: existingDraft.testId,
                            attemptVersion: existingDraft.attemptVersion,
                            lastSavedAt: existingDraft.lastSavedAt,
                            startedAt: existingDraft.startedAt,
                            expiresAt: existingDraft.expiresAt,
                            serverNow: nowDate.toISOString()
                        }
                        : undefined
                });
                return;
            }
            throw upsertErr;
        }
        // 3. Post-upsert race guard: prevent draft resurrection if a concurrent submit finalized milliseconds earlier
        const postSubmitCheck = await TestSubmission.findOne(finalizedQuery)
            .select('submissionId submittedAt')
            .lean();
        if (postSubmitCheck) {
            await TestSubmission.deleteOne({ submissionId: progressKey }).catch(() => { });
            res.status(409).json({
                success: false,
                message: 'Exam has already been finalized and submitted. Autosave rejected.',
                data: {
                    submissionId: postSubmitCheck.submissionId,
                    submittedAt: postSubmitCheck.submittedAt
                }
            });
            return;
        }
        res.status(200).json({
            success: true,
            message: 'Progress autosaved successfully',
            data: {
                submissionId: updated.submissionId,
                testId: updated.testId,
                timeSpentSeconds: updated.timeSpentSeconds,
                attemptVersion: updated.attemptVersion,
                lastSavedAt: updated.lastSavedAt,
                startedAt: updated.startedAt,
                expiresAt: updated.expiresAt,
                serverNow: nowDate.toISOString(),
                updatedAt: updated.updatedAt
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Retrieve saved progress for an ongoing test attempt.
 */
export const getTestProgress = async (req, res) => {
    try {
        const id = String(req.params.id);
        const test = await TestSeries.findOne({
            $or: [{ id }, { slug: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
        });
        if (!test) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        let studentId;
        if (req.user) {
            const authId = String(req.user._id || req.user.id);
            if (req.query.studentId && String(req.query.studentId) !== authId) {
                const role = String(req.user.role || '').toUpperCase();
                const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER'].includes(role);
                if (!isAdmin) {
                    res.status(403).json({
                        success: false,
                        message: 'Forbidden: You cannot access test progress for another student account.'
                    });
                    return;
                }
                studentId = String(req.query.studentId);
            }
            else {
                studentId = authId;
            }
        }
        else {
            const candidateGuestId = String(req.query.studentId || '');
            if (!candidateGuestId.startsWith('guest-')) {
                res.status(401).json({
                    success: false,
                    message: 'Authentication required to access student test progress.'
                });
                return;
            }
            studentId = candidateGuestId;
        }
        const progressKey = `progress_${test.id}_${studentId}`;
        // Only restore an active IN_PROGRESS draft (never restore old SUBMITTED answers on a re-attempt)
        let progress = await TestSubmission.findOne({
            submissionId: progressKey,
            status: 'IN_PROGRESS'
        }).sort({ updatedAt: -1 });
        if (!progress) {
            const latestSubmitted = await TestSubmission.findOne({
                testId: test.id,
                studentId: String(studentId),
                status: 'SUBMITTED'
            }).sort({ updatedAt: -1 });
            if (!latestSubmitted) {
                res.status(200).json({ success: true, data: null, message: 'No saved progress found' });
                return;
            }
            progress = latestSubmitted;
        }
        res.status(200).json({
            success: true,
            data: {
                submissionId: progress.submissionId,
                testId: progress.testId,
                timeSpentSeconds: progress.timeSpentSeconds,
                responses: progress.responses,
                status: progress.status || 'IN_PROGRESS',
                isFinalized: progress.status === 'SUBMITTED',
                score: progress.status === 'SUBMITTED' ? progress.score : undefined,
                attemptVersion: progress.attemptVersion,
                lastSavedAt: progress.lastSavedAt || progress.updatedAt,
                updatedAt: progress.updatedAt
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Retrieve unlocked solutions after scheduled release delay.
 * Strict server validation: Rejects early requests with 403 Forbidden.
 */
export const getTestSeriesSubmissionSolution = async (req, res) => {
    try {
        const { submissionId } = req.params;
        const submission = await TestSubmission.findOne({ submissionId });
        if (!submission) {
            res.status(404).json({ success: false, message: 'Submission record not found' });
            return;
        }
        // Ownership & Role Verification
        const candidateRequesterIds = req.user
            ? Array.from(new Set([String(req.user?._id || ''), String(req.user?.id || '')].filter(Boolean)))
            : [];
        const requesterEmail = req.user?.email ? String(req.user.email).trim().toLowerCase() : '';
        const isOwner = Boolean(candidateRequesterIds.includes(String(submission.studentId)) ||
            (requesterEmail && submission.studentEmail && String(submission.studentEmail).trim().toLowerCase() === requesterEmail));
        const requesterRoleUpper = String(req.user?.role || '').toUpperCase();
        const isAdmin = Boolean(req.user && ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY'].includes(requesterRoleUpper));
        const isGuestSubmission = String(submission.studentId).startsWith('guest-');
        if (!isGuestSubmission && !isOwner && !isAdmin) {
            res.status(403).json({
                success: false,
                message: 'Access Denied: You are not authorized to access this submission’s solutions.'
            });
            return;
        }
        // If schedule release is disabled or delay is 0, solutions are immediately unlocked
        const isReleaseScheduleEnabled = Boolean(submission.solutionSchedule?.enabled);
        const unlockTime = submission.solutionSchedule?.solutionUnlockAt
            ? new Date(submission.solutionSchedule.solutionUnlockAt)
            : new Date(submission.submittedAt);
        const now = new Date();
        if (isReleaseScheduleEnabled && now.getTime() < unlockTime.getTime()) {
            res.status(403).json({
                success: false,
                isUnlocked: false,
                message: `Solutions are locked and scheduled to unlock on ${unlockTime.toLocaleString('en-IN')}`,
                solutionUnlockAt: unlockTime,
                submittedAt: submission.submittedAt,
                releaseDelayHours: submission.solutionSchedule?.releaseDelayHours || 0,
                hasPdf: Boolean(submission.solutionSchedule?.pdfSolutionUrl),
                hasVideo: Boolean(submission.solutionSchedule?.videoSolutionUrl)
            });
            return;
        }
        // Unlocked! Always use configured URLs (fallback to test catalog snapshot)
        const test = await TestSeries.findOne({
            $or: [
                { id: submission.testId },
                { slug: submission.testId },
                { _id: String(submission.testId).match(/^[0-9a-fA-F]{24}$/) ? submission.testId : null }
            ].filter(Boolean)
        });
        const pdfUrl = test?.solutionRelease?.pdfUrl || submission.solutionSchedule?.pdfSolutionUrl || '';
        const videoUrl = test?.solutionRelease?.videoUrl || submission.solutionSchedule?.videoSolutionUrl || '';
        // Mark as UNLOCKED in DB
        if (submission.solutionSchedule.releaseStatus !== 'UNLOCKED') {
            submission.solutionSchedule.releaseStatus = 'UNLOCKED';
            await submission.save().catch(() => { });
        }
        // Collect question-level solutions
        const questionSolutions = (test?.questions || [])
            .map((q) => ({
            questionId: q.id || q._id,
            questionNumber: q.questionNumber,
            explanation: q.explanation || '',
            shortcutTrick: q.shortcutTrick || '',
            formulaKey: q.formulaKey || '',
            correctAnswer: q.correctAnswer || '',
            numericalAnswer: q.numericalAnswer || '',
            videoSolutionUrl: q.videoSolutionUrl || undefined,
            pdfSolutionUrl: q.pdfSolutionUrl || undefined
        }));
        res.status(200).json({
            success: true,
            isUnlocked: true,
            message: 'Solutions unlocked successfully',
            data: {
                submissionId: submission.submissionId,
                submittedAt: submission.submittedAt,
                solutionUnlockAt: submission.solutionSchedule.solutionUnlockAt,
                pdfSolutionUrl: pdfUrl || undefined,
                videoSolutionUrl: videoUrl || undefined,
                questionSolutions: questionSolutions.length > 0 ? questionSolutions : undefined,
                questions: test?.questions || []
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Public/Safe Status Check endpoint for countdown timer
 * Does NOT return raw solution URLs
 */
export const getTestSeriesSubmissionStatus = async (req, res) => {
    try {
        const { submissionId } = req.params;
        const submission = await TestSubmission.findOne({ submissionId: String(submissionId) });
        if (!submission) {
            res.status(404).json({ success: false, message: 'Submission not found' });
            return;
        }
        // Security (H-08): Enforce ownership on non-guest submission status lookups
        const requesterId = req.user?.id || req.user?._id;
        const isOwner = Boolean(requesterId && String(submission.studentId) === String(requesterId));
        const requesterRoleUpper = String(req.user?.role || '').toUpperCase();
        const isAdmin = Boolean(req.user && ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY'].includes(requesterRoleUpper));
        const isGuestSubmission = String(submission.studentId).startsWith('guest-');
        if (!isGuestSubmission && !isOwner && !isAdmin) {
            res.status(403).json({ success: false, message: 'Access denied: You are not authorized to view this submission status.' });
            return;
        }
        const now = new Date();
        const unlockTime = new Date(submission.solutionSchedule.solutionUnlockAt);
        const isUnlocked = now.getTime() >= unlockTime.getTime();
        res.status(200).json({
            success: true,
            data: {
                submissionId: submission.submissionId,
                testId: submission.testId,
                submittedAt: submission.submittedAt,
                releaseDelayHours: submission.solutionSchedule.releaseDelayHours,
                solutionUnlockAt: submission.solutionSchedule.solutionUnlockAt,
                isUnlocked,
                enabled: submission.solutionSchedule.enabled,
                hasPdf: Boolean(submission.solutionSchedule.pdfSolutionUrl),
                hasVideo: Boolean(submission.solutionSchedule.videoSolutionUrl)
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Admin Overview: Total submissions, scheduled, unlocked, disabled, and URL status
 */
export const getTestSeriesSolutionAdminOverview = async (req, res) => {
    try {
        const id = String(req.params.id);
        const test = await TestSeries.findOne({
            $or: [{ id }, { slug: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
        });
        if (!test) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        const testId = test.id;
        const now = new Date();
        // Single MongoDB aggregation instead of loading all TestSubmission documents into Node RAM
        const [aggStats] = await TestSubmission.aggregate([
            { $match: { testId, status: 'SUBMITTED' } },
            {
                $group: {
                    _id: null,
                    totalSubmissions: { $sum: 1 },
                    disabledReleases: {
                        $sum: {
                            $cond: [{ $ne: ['$solutionSchedule.enabled', true] }, 1, 0]
                        }
                    },
                    scheduledReleases: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$solutionSchedule.enabled', true] },
                                        { $gt: ['$solutionSchedule.solutionUnlockAt', now] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    unlockedSubmissions: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ['$solutionSchedule.enabled', true] },
                                        { $lte: ['$solutionSchedule.solutionUnlockAt', now] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            }
        ]).option({ maxTimeMS: 4000 });
        const totalSubmissions = aggStats?.totalSubmissions || 0;
        const scheduledReleases = aggStats?.scheduledReleases || 0;
        const unlockedSubmissions = aggStats?.unlockedSubmissions || 0;
        const disabledReleases = aggStats?.disabledReleases || 0;
        res.status(200).json({
            success: true,
            data: {
                testId,
                title: test.title,
                solutionRelease: test.solutionRelease || {
                    enabled: false,
                    pdfUrl: '',
                    videoUrl: '',
                    releaseDelayHours: 24
                },
                overview: {
                    totalSubmissions,
                    scheduledReleases,
                    unlockedSubmissions,
                    disabledReleases,
                    pdfConfigured: Boolean(test.solutionRelease?.pdfUrl),
                    videoConfigured: Boolean(test.solutionRelease?.videoUrl),
                    releaseDelayHours: test.solutionRelease?.releaseDelayHours || 24,
                    enabled: Boolean(test.solutionRelease?.enabled)
                }
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Admin Solution Configuration Update
 * Validates Google Drive URL format, PDF URL, delay dropdown (12, 24, 48, 72)
 * Enforces at least one URL if enabled.
 * Does NOT reset existing students' scheduled unlock timers!
 */
export const updateTestSeriesSolutionConfig = async (req, res) => {
    try {
        const id = String(req.params.id);
        const { enabled, pdfUrl, videoUrl, releaseDelayHours } = req.body;
        const test = await TestSeries.findOne({
            $or: [{ id }, { slug: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
        });
        if (!test) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        const delay = [12, 24, 48, 72].includes(Number(releaseDelayHours)) ? Number(releaseDelayHours) : 24;
        const trimmedPdf = typeof pdfUrl === 'string' ? pdfUrl.trim() : '';
        const trimmedVideo = typeof videoUrl === 'string' ? videoUrl.trim() : '';
        // Validation: If enabling, at least one valid solution URL must be provided
        if (enabled) {
            if (!trimmedPdf && !trimmedVideo) {
                res.status(400).json({
                    success: false,
                    message: 'At least one valid solution URL (PDF, Google Drive Video, or YouTube Video) must be provided to enable Scheduled Solution Release.'
                });
                return;
            }
        }
        // Validate Video URL format strictly by parsed hostname (supports Google Drive and YouTube)
        if (trimmedVideo) {
            let isValidVideoHost = false;
            try {
                const parsedVideo = new URL(trimmedVideo);
                const host = parsedVideo.hostname.toLowerCase();
                const isHttp = parsedVideo.protocol === 'http:' || parsedVideo.protocol === 'https:';
                const isDrive = host === 'drive.google.com';
                const isYouTube = host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
                isValidVideoHost = isHttp && (isDrive || isYouTube);
            }
            catch {
                isValidVideoHost = false;
            }
            if (!isValidVideoHost) {
                res.status(400).json({
                    success: false,
                    message: 'Video Solution URL must be a valid Google Drive (drive.google.com) or YouTube (youtube.com / youtu.be) link.'
                });
                return;
            }
        }
        // Validate PDF URL format
        if (trimmedPdf && !trimmedPdf.startsWith('http://') && !trimmedPdf.startsWith('https://')) {
            res.status(400).json({
                success: false,
                message: 'PDF Solution URL must start with http:// or https://.'
            });
            return;
        }
        test.solutionRelease = {
            enabled: Boolean(enabled),
            pdfUrl: trimmedPdf,
            videoUrl: trimmedVideo,
            releaseDelayHours: delay
        };
        await test.save();
        await invalidateTestSeriesCache();
        res.status(200).json({
            success: true,
            message: 'Scheduled solution release configuration updated successfully',
            data: test.solutionRelease
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Unlock Paid Test Series after verified Razorpay checkout
 */
export const unlockTestSeries = async (req, res) => {
    try {
        const id = String(req.params.id);
        const { paymentId } = req.body;
        if (!paymentId) {
            res.status(400).json({ success: false, message: 'Payment reference ID is required to unlock content' });
            return;
        }
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Authentication required' });
            return;
        }
        const studentIdentifier = req.user._id?.toString() || req.user?.id;
        // Verify payment in Order database
        const verifiedOrder = await Order.findOne({
            $or: [
                { paymentId: String(paymentId).trim() },
                { orderId: String(paymentId).trim() }
            ],
            status: 'SUCCESS'
        });
        if (!verifiedOrder) {
            res.status(400).json({
                success: false,
                message: 'Payment verification failed: No completed transaction found for this reference'
            });
            return;
        }
        // Security check: ensure order belongs to authenticated student
        if (verifiedOrder.userId && verifiedOrder.userId.toString() !== studentIdentifier && verifiedOrder.studentEmail !== req.user.email) {
            res.status(403).json({
                success: false,
                message: 'Security violation: Payment transaction does not match this student account'
            });
            return;
        }
        const test = await TestSeries.findOne({
            $or: [{ id }, { slug: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
        });
        if (!test) {
            res.status(404).json({ success: false, message: 'Test Series not found' });
            return;
        }
        // Verify order actually purchased this test series (or all-access)
        const orderCourseId = String(verifiedOrder.courseId || '').trim();
        const matchesTest = orderCourseId === test.id ||
            orderCourseId === test.slug ||
            orderCourseId === String(test._id) ||
            orderCourseId === 'all-access';
        if (!matchesTest) {
            res.status(403).json({
                success: false,
                message: 'Security violation: Payment transaction was issued for a different course or test series'
            });
            return;
        }
        // Atomic $addToSet updates prevent lost updates under concurrent unlock calls
        const testKey = test.id || String(test._id);
        await Promise.all([
            TestSeries.updateOne({ _id: test._id }, { $addToSet: { unlockedStudents: studentIdentifier } }),
            User.updateOne({ _id: studentIdentifier }, { $addToSet: { enrolledCourses: testKey } })
        ]);
        res.status(200).json({
            success: true,
            message: 'Test Series unlocked and verified successfully',
            data: {
                testId: test.id,
                isUnlocked: true,
                paymentId
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * GET /api/v1/test-series/my-submissions
 * Returns the authenticated student's real attended/submitted tests joined against live (non-deleted) TestSeries.
 */
export const getMyTestSubmissions = async (req, res) => {
    try {
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Authentication required' });
            return;
        }
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        const studentIdentifiers = Array.from(new Set([
            req.user._id ? String(req.user._id) : '',
            req.user.id ? String(req.user.id) : '',
            req.user.studentId ? String(req.user.studentId) : ''
        ].filter(Boolean)));
        const orClauses = [];
        if (studentIdentifiers.length > 0) {
            orClauses.push({ studentId: { $in: studentIdentifiers } });
        }
        if (req.user.email) {
            orClauses.push({ studentEmail: String(req.user.email).trim() });
        }
        if (orClauses.length === 0) {
            res.status(200).json({ success: true, data: [] });
            return;
        }
        const [submissions, deletedConfig] = await Promise.all([
            TestSubmission.find({ $or: orClauses })
                .sort({ submittedAt: -1, updatedAt: -1 })
                .lean(),
            CMSConfig.findOne({ key: 'deleted_test_series_ids' }).lean().catch(() => null)
        ]);
        const deletedSet = new Set((Array.isArray(deletedConfig?.data) ? deletedConfig.data : []).map((d) => String(d).toLowerCase()));
        const testIds = Array.from(new Set(submissions.map((s) => String(s.testId || '')).filter(Boolean)));
        const objectIds = testIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
        const liveTests = testIds.length > 0
            ? await TestSeries.find({
                $and: [
                    {
                        $or: [
                            { id: { $in: testIds } },
                            { slug: { $in: testIds } },
                            ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : [])
                        ]
                    },
                    { status: { $nin: ['Draft', 'Archived'] } }
                ]
            })
                .select('_id id slug title examType format totalQuestions totalMarks status')
                .lean()
            : [];
        const liveMap = new Map();
        liveTests.forEach((t) => {
            const idLow = t.id ? String(t.id).toLowerCase() : '';
            const slugLow = t.slug ? String(t.slug).toLowerCase() : '';
            const objLow = t._id ? String(t._id).toLowerCase() : '';
            if (deletedSet.has(idLow) || deletedSet.has(slugLow) || deletedSet.has(objLow))
                return;
            if (idLow)
                liveMap.set(idLow, t);
            if (slugLow)
                liveMap.set(slugLow, t);
            if (objLow)
                liveMap.set(objLow, t);
        });
        // Deduplicate per live test (keep latest submission / progress)
        const seenCanonical = new Set();
        const results = [];
        for (const sub of submissions) {
            const rawKey = String(sub.testId || '').toLowerCase();
            const liveTest = liveMap.get(rawKey);
            if (!liveTest)
                continue; // Exclude deleted or archived tests
            const canonicalId = String(liveTest.slug || liveTest.id || liveTest._id);
            if (seenCanonical.has(canonicalId.toLowerCase()))
                continue;
            seenCanonical.add(canonicalId.toLowerCase());
            const responsesObj = sub.responses && typeof sub.responses === 'object'
                ? sub.responses
                : {};
            const attemptedCount = typeof sub.correctCount === 'number' && typeof sub.incorrectCount === 'number' && sub.status === 'SUBMITTED'
                ? Number(sub.correctCount) + Number(sub.incorrectCount)
                : Object.keys(responsesObj).length;
            results.push({
                submissionId: sub.submissionId,
                testId: String(liveTest.id || liveTest.slug || liveTest._id),
                slug: liveTest.slug || liveTest.id,
                title: liveTest.title,
                examType: liveTest.examType || 'JEE Main',
                format: liveTest.format || 'Mock Test',
                totalScore: Number(sub.score || 0),
                maxScore: Number(sub.totalMarks || liveTest.totalMarks || 0),
                correctCount: Number(sub.correctCount || 0),
                incorrectCount: Number(sub.incorrectCount || 0),
                unattemptedCount: Number(sub.unattemptedCount || 0),
                attemptedCount,
                totalQuestions: Number(liveTest.totalQuestions || 0),
                accuracy: Number(sub.accuracy || 0),
                timeSpentSeconds: Number(sub.timeSpentSeconds || 0),
                responses: responsesObj,
                status: sub.status || 'SUBMITTED',
                submittedAt: sub.submittedAt || sub.lastSavedAt || sub.updatedAt
            });
        }
        res.status(200).json({ success: true, data: results });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message || 'Failed to fetch submissions' });
    }
};

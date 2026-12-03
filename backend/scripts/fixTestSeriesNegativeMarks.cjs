const dns = require('node:dns');
dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);

const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!MONGO_URI) {
  console.error('[Migration Error]: MONGO_URI environment variable is required.');
  process.exit(1);
}

async function run() {
  console.log('[Migration] Connecting to MongoDB...');
  await mongoose.connect(MONGO_URI);

  const db = mongoose.connection.db;
  const collections = await db.listCollections().toArray();
  const tsColName =
    collections.find((c) => c.name.toLowerCase() === 'testseries')?.name || 'testseries';

  const col = db.collection(tsColName);
  const docs = await col.find({}).toArray();
  console.log(`[Migration] Found ${docs.length} TestSeries document(s) in '${tsColName}'.`);

  let updatedTests = 0;
  let updatedQuestions = 0;

  for (const doc of docs) {
    const currentCorrect =
      typeof doc.markingScheme?.correct === 'number' && doc.markingScheme.correct > 0
        ? doc.markingScheme.correct
        : 4;
    const currentIncorrect =
      typeof doc.markingScheme?.incorrect === 'number' ? doc.markingScheme.incorrect : 0;

    let needsUpdate = currentIncorrect === 0 || !doc.markingScheme;
    const targetIncorrect = currentIncorrect > 0 ? currentIncorrect : 1;

    const updatedQs = Array.isArray(doc.questions)
      ? doc.questions.map((q) => {
          const qNeg = typeof q.negativeMarks === 'number' ? q.negativeMarks : 0;
          if (qNeg === 0 || q.negativeMarks === undefined || q.negativeMarks === null) {
            needsUpdate = true;
            updatedQuestions += 1;
            return { ...q, negativeMarks: targetIncorrect };
          }
          return q;
        })
      : doc.questions;

    if (needsUpdate) {
      await col.updateOne(
        { _id: doc._id },
        {
          $set: {
            markingScheme: {
              correct: currentCorrect,
              incorrect: targetIncorrect,
              unattempted: 0
            },
            ...(Array.isArray(updatedQs) ? { questions: updatedQs } : {})
          }
        }
      );
      updatedTests += 1;
      console.log(`  Updated: ${doc.title || doc.slug || doc._id} -> markingScheme: +${currentCorrect} / -${targetIncorrect}`);
    }
  }

  console.log(`[Migration] Done. Updated ${updatedTests}/${docs.length} test series (${updatedQuestions} questions updated to -1 negative marking).`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('[Migration Error]:', err);
  process.exit(1);
});

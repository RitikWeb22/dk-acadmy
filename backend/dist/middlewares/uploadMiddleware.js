import multer from 'multer';
const memoryStorage = multer.memoryStorage();
export const uploadPdfMiddleware = multer({
    storage: memoryStorage,
    limits: {
        fileSize: 50 * 1024 * 1024 // 50MB
    },
    fileFilter: (_req, file, cb) => {
        const name = (file.originalname || '').toLowerCase();
        const mime = String(file.mimetype || '').toLowerCase();
        const isPdf = name.endsWith('.pdf') && (mime === 'application/pdf' || mime === 'application/octet-stream');
        const isDocx = (name.endsWith('.docx') || name.endsWith('.doc')) &&
            (mime.includes('word') || mime.includes('officedocument') || mime === 'application/octet-stream');
        const isText = (name.endsWith('.txt') || name.endsWith('.csv') || name.endsWith('.tsv')) &&
            (mime.startsWith('text/') || mime === 'application/csv' || mime === 'application/octet-stream');
        if (isPdf || isDocx || isText) {
            cb(null, true);
        }
        else {
            cb(new Error('Only PDF (.pdf), Word (.docx, .doc), or plain text (.txt, .csv, .tsv) documents are allowed.'));
        }
    }
});

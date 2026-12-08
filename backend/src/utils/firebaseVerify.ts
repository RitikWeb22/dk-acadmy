import jwt from 'jsonwebtoken';

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedCerts: { certs: Record<string, string>; expiresAt: number } | null = null;

const fetchGooglePublicCerts = async (): Promise<Record<string, string>> => {
  const now = Date.now();
  if (cachedCerts && now < cachedCerts.expiresAt) {
    return cachedCerts.certs;
  }

  const res = await fetch(GOOGLE_CERTS_URL, {
    method: 'GET',
    signal: AbortSignal.timeout(8000),
    headers: { Accept: 'application/json' }
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public certificates (${res.status})`);
  }

  const certs = (await res.json()) as Record<string, string>;
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600 * 1000;

  cachedCerts = { certs, expiresAt: now + ttlMs };
  return certs;
};

export interface VerifiedFirebaseToken {
  sub: string;
  aud: string;
  iss: string;
  auth_time?: number;
  phone_number?: string;
}

export const verifyFirebaseIdToken = async (
  idToken: string,
  options?: { maxAuthAgeSeconds?: number }
): Promise<VerifiedFirebaseToken> => {
  const decodedComplete = jwt.decode(idToken, { complete: true }) as
    | { header?: { kid?: string; alg?: string }; payload?: any }
    | null;

  if (!decodedComplete?.header?.kid || !decodedComplete?.payload?.aud) {
    throw new Error('Invalid Firebase verification token.');
  }

  const configuredProjectId =
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.VITE_FIREBASE_PROJECT_ID?.trim();

  if (!configuredProjectId) {
    throw new Error('Firebase Phone Auth is not configured on the server (FIREBASE_PROJECT_ID missing).');
  }
  const projectId = configuredProjectId;

  let certs = await fetchGooglePublicCerts();
  let cert = certs[decodedComplete.header.kid];

  if (!cert) {
    cachedCerts = null;
    certs = await fetchGooglePublicCerts();
    cert = certs[decodedComplete.header.kid];
  }

  if (!cert) {
    throw new Error('Unable to match Firebase signing certificate.');
  }

  const verified = jwt.verify(idToken, cert, {
    algorithms: ['RS256'],
    audience: projectId,
    issuer: `https://securetoken.google.com/${projectId}`
  }) as VerifiedFirebaseToken;

  if (!verified?.sub) {
    throw new Error('Firebase token missing subject.');
  }

  // Enforce recent authentication for sensitive flows (e.g., password reset)
  const maxAge = options?.maxAuthAgeSeconds;
  if (typeof maxAge === 'number' && maxAge > 0) {
    const authTimeSec = Number(verified.auth_time || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!authTimeSec || nowSec - authTimeSec > maxAge) {
      throw new Error('Firebase OTP verification is too old. Please verify a fresh OTP.');
    }
  }

  return verified;
};

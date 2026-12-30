import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { getCircuitBreaker } from '../utils/circuitBreaker.js';

const whatsAppBreaker = getCircuitBreaker({
  name: 'meta-whatsapp',
  failureThreshold: 5,
  resetTimeoutMs: 30_000,
  successThreshold: 2,
  operationTimeoutMs: 12_000
});

export const formatIndianWhatsAppNumber = (phone: string): string => {
  const digitsOnly = phone.toString().replace(/\D/g, '');
  const tenDigit = digitsOnly.slice(-10);
  return `91${tenDigit}`;
};

export interface WhatsAppSendResult {
  success: boolean;
  deliveredVia: 'whatsapp' | 'console';
  messageId?: string;
  error?: string;
}

/**
 * Sends a 6-digit verification / recovery OTP to a student via WhatsApp
 * Uses Meta WhatsApp Cloud API (Free Tier 1,000 conversations/month)
 */
export const sendWhatsAppOtp = async (
  phone: string,
  studentName: string,
  otp: string
): Promise<WhatsAppSendResult> => {
  const cleanPhone = phone.toString().replace(/\D/g, '').slice(-10);
  if (!cleanPhone || cleanPhone.length !== 10) {
    logger.warn({ phone }, '[WhatsAppService] Invalid 10-digit phone number provided');
    return { success: false, deliveredVia: 'console', error: 'Invalid 10-digit phone number' };
  }

  const recipient = formatIndianWhatsAppNumber(cleanPhone);
  const displayName = studentName?.trim() || 'Aspirant';

  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();

  // If Meta API credentials are not yet configured in .env, refuse plaintext OTP logging in production
  if (!token || !phoneId) {
    if (env.NODE_ENV === 'production') {
      logger.error('[WhatsAppService] Refusing console OTP fallback in production (WHATSAPP credentials not configured)');
      return { success: false, deliveredVia: 'console', error: 'WhatsApp delivery service is not configured.' };
    }
    logger.debug(
      { recipientTail: recipient.slice(-4), otp },
      '[WhatsAppService] DEV WhatsApp OTP fallback (WhatsApp credentials not configured)'
    );
    return { success: true, deliveredVia: 'console' };
  }

  const messageBody = `*DK ACADEMY JEE — Account Recovery*\n\nHello *${displayName}*,\n\nYour 6-digit password recovery code is:\n\n👉 *${otp}*\n\n⏱ This code is valid for *10 minutes*.\nPlease do not share this code with anyone.\n\n— Team DK Academy JEE`;

  try {
    const url = `https://graph.facebook.com/v20.0/${phoneId}/messages`;
    const response = await whatsAppBreaker.execute(() =>
      fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recipient,
          type: 'text',
          text: {
            preview_url: false,
            body: messageBody
          }
        })
      })
    );

    const data: any = await response.json();

    if (!response.ok) {
      const errMsg = data?.error?.message || `HTTP ${response.status} from WhatsApp API`;
      logger.error({ error: data, phone: recipient }, '[WhatsAppService] Meta API error');
      return { success: false, deliveredVia: 'whatsapp', error: errMsg };
    }

    const messageId = data?.messages?.[0]?.id;
    logger.info({ messageId, recipient }, '[WhatsAppService] WhatsApp OTP delivered successfully');
    return { success: true, deliveredVia: 'whatsapp', messageId };
  } catch (err: any) {
    logger.error({ error: err.message, recipient }, '[WhatsAppService] Network error sending WhatsApp message');
    return { success: false, deliveredVia: 'whatsapp', error: err.message };
  }
};

export interface LeadAlertPayload {
  leadId: string;
  fullName: string;
  mobile: string;
  email?: string;
  currentClass?: string;
  targetBatch?: string;
  queryNotes?: string;
  source?: string;
}

/**
 * Silently sends a new lead alert to the admin's WhatsApp number via Meta WhatsApp Cloud API.
 * Does not redirect the student.
 */
export const sendWhatsAppLeadAlert = async (
  adminPhone: string,
  lead: LeadAlertPayload
): Promise<WhatsAppSendResult> => {
  const cleanPhone = String(adminPhone || '').replace(/\D/g, '').slice(-10);
  if (cleanPhone.length !== 10) {
    return { success: false, deliveredVia: 'console', error: 'Invalid admin WhatsApp number' };
  }

  const recipient = formatIndianWhatsAppNumber(cleanPhone);
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();

  if (!token || !phoneId) {
    logger.warn(
      { recipientTail: recipient.slice(-4), leadId: lead.leadId },
      '[WhatsAppService] WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID not configured; skipping WhatsApp lead alert'
    );
    return { success: false, deliveredVia: 'console', error: 'WhatsApp API credentials not configured' };
  }

  const lines = [
    `*New Lead (${lead.leadId})*`,
    `Name: ${lead.fullName}`,
    `Phone: ${lead.mobile}`,
    lead.email ? `Email: ${lead.email}` : '',
    lead.currentClass ? `Class: ${lead.currentClass}` : '',
    lead.targetBatch ? `Batch/Offer: ${lead.targetBatch}` : '',
    lead.queryNotes ? `Notes: ${lead.queryNotes}` : '',
    lead.source ? `Source: ${lead.source}` : ''
  ].filter(Boolean);

  try {
    const url = `https://graph.facebook.com/v20.0/${phoneId}/messages`;
    const response = await whatsAppBreaker.execute(() =>
      fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recipient,
          type: 'text',
          text: {
            preview_url: false,
            body: lines.join('\n')
          }
        })
      })
    );

    const data: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      const errMsg = data?.error?.message || `HTTP ${response.status} from WhatsApp API`;
      logger.error({ error: data, recipientTail: recipient.slice(-4) }, '[WhatsAppService] Lead alert API error');
      return { success: false, deliveredVia: 'whatsapp', error: errMsg };
    }

    const messageId = data?.messages?.[0]?.id;
    logger.info({ messageId, leadId: lead.leadId, recipientTail: recipient.slice(-4) }, '[WhatsAppService] Admin lead alert sent');
    return { success: true, deliveredVia: 'whatsapp', messageId };
  } catch (err: any) {
    logger.error({ error: err.message, leadId: lead.leadId }, '[WhatsAppService] Network error sending lead alert');
    return { success: false, deliveredVia: 'whatsapp', error: err.message };
  }
};

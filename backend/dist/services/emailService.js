import nodemailer from 'nodemailer';
import ejs from 'ejs';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
let transporter = null;
export const getEmailTransporter = () => {
    if (transporter)
        return transporter;
    const host = env.SMTP_HOST || 'smtp.hostinger.com';
    const port = env.SMTP_PORT || 465;
    const user = env.SMTP_USER || 'info@dkacademyjee.com';
    const pass = env.SMTP_PASS;
    if (!pass || pass.trim() === '') {
        logger.warn('[EmailService] SMTP_PASS is empty in backend/.env. OTPs will be displayed in server logs for testing.');
        return null;
    }
    try {
        transporter = nodemailer.createTransport({
            host,
            port: Number(port),
            secure: env.SMTP_SECURE ?? (Number(port) === 465),
            connectionTimeout: 8000,
            greetingTimeout: 8000,
            socketTimeout: 15000,
            auth: {
                user,
                pass
            },
            tls: {
                // Security (H-16): Always validate SMTP TLS certificates in production
                rejectUnauthorized: true,
                minVersion: 'TLSv1.2'
            }
        });
        return transporter;
    }
    catch (err) {
        logger.error({ err: err.message }, '[EmailService] Failed to initialize Nodemailer transporter');
        return null;
    }
};
/**
 * Dispatches 6-digit OTP email to student for account password reset
 */
const escapeEmailHtml = (str) => str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
export const sendPasswordResetOtpEmail = async (toEmail, studentName, otp) => {
    const mailer = getEmailTransporter();
    const cleanEmail = toEmail.trim().toLowerCase();
    const displayName = studentName?.trim() || 'Aspirant';
    const safeHtmlDisplayName = escapeEmailHtml(displayName);
    if (!mailer) {
        // Security (H-16): Never log plaintext OTPs to stdout in production
        if (env.NODE_ENV === 'production') {
            logger.error('[EmailService] Refusing console OTP fallback in production (SMTP_PASS not configured)');
            return { success: false, deliveredVia: 'console', error: 'Email delivery service is not configured.' };
        }
        console.log('\n======================================================');
        console.log(`[DEV OTP DISPATCH] DK Academy JEE Account Recovery`);
        console.log(`Recipient : ${cleanEmail} (${displayName})`);
        console.log(`OTP Code  : >>> ${otp} <<< (Valid for 10 minutes)`);
        console.log('======================================================\n');
        return { success: true, deliveredVia: 'console' };
    }
    try {
        const fromName = env.SMTP_FROM_NAME || 'DK Academy JEE';
        const fromEmail = env.SMTP_FROM || env.SMTP_USER || 'info@dkacademyjee.com';
        const currentYear = new Date().getFullYear();
        await mailer.sendMail({
            from: `"${fromName}" <${fromEmail}>`,
            to: cleanEmail,
            subject: `${otp} is your DK Academy verification code`,
            text: `Hello ${displayName},\n\nYour 6-digit verification code to reset your DK Academy password is: ${otp}\n\nThis code will expire in 10 minutes.\n\nFor security reasons, never share this OTP with anyone. If you did not request this, please ignore this email.\n\nDK Academy JEE\nSupport: info@dkacademyjee.com`,
            html: `
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>${otp} — Verification Code</title>
        </head>
        <body style="margin: 0; padding: 0; background-color: #f4f6f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color: #1e293b; -webkit-font-smoothing: antialiased;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color: #f4f6f9; padding: 40px 16px;">
            <tr>
              <td align="center">
                <!-- Main Clean Light Card -->
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width: 500px; background-color: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; border-top: 4px solid #1e3a8a; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.04); overflow: hidden;">
                  
                  <!-- Clean Header -->
                  <tr>
                    <td style="padding: 28px 32px 20px; border-bottom: 1px solid #f1f5f9;">
                      <h1 style="margin: 0; font-size: 20px; font-weight: 800; color: #0f172a; letter-spacing: -0.3px;">
                        DK ACADEMY
                      </h1>
                      <div style="margin-top: 4px; font-size: 11px; font-weight: 700; color: #64748b; letter-spacing: 1.5px; text-transform: uppercase;">
                        JEE MAIN &bull; ADVANCED &bull; BITSAT
                      </div>
                    </td>
                  </tr>

                  <!-- Main Content Area -->
                  <tr>
                    <td style="padding: 28px 32px 24px;">
                      <p style="margin: 0 0 14px; font-size: 14px; line-height: 1.6; color: #334155;">
                        Hello <strong>${safeHtmlDisplayName}</strong>,
                      </p>

                      <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #334155;">
                        We received a request to reset your password. Use the verification code below on the portal to proceed:
                      </p>

                      <!-- Clean Light OTP Box -->
                      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; margin: 0 0 22px;">
                        <tr>
                          <td style="padding: 22px 16px; text-align: center;">
                            <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; color: #64748b; margin-bottom: 8px;">
                              One-Time Password (OTP)
                            </div>
                            <div style="font-family: -apple-system, BlinkMacSystemFont, 'SF Mono', Consolas, Monaco, monospace; font-size: 38px; font-weight: 800; letter-spacing: 8px; color: #1e3a8a; margin: 4px 0 8px; margin-left: 8px;">
                              ${otp}
                            </div>
                            <div style="font-size: 12px; color: #64748b;">
                              ⏱ Valid for <strong>10 minutes</strong>
                            </div>
                          </td>
                        </tr>
                      </table>

                      <!-- Security Advisory Notice -->
                      <div style="background-color: #f8fafc; border-left: 3px solid #94a3b8; padding: 12px 14px; border-radius: 4px; font-size: 12px; line-height: 1.55; color: #475569; margin: 0 0 16px;">
                        <strong>Security Notice:</strong> Never share this code with anyone. DK Academy will never ask for your verification code. If you did not make this request, you can safely ignore this email.
                      </div>
                    </td>
                  </tr>

                  <!-- Clean Minimal Footer -->
                  <tr>
                    <td style="padding: 18px 32px; background-color: #fafbfc; border-top: 1px solid #f1f5f9; text-align: center; font-size: 11px; color: #94a3b8; line-height: 1.5;">
                      <div>DK Academy JEE &bull; Support: <a href="mailto:info@dkacademyjee.com" style="color: #64748b; text-decoration: underline;">info@dkacademyjee.com</a></div>
                      <div style="margin-top: 4px;">&copy; ${currentYear} DK Academy. All rights reserved.</div>
                    </td>
                  </tr>

                </table>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `
        });
        logger.info({ to: cleanEmail }, '[EmailService] Password reset OTP sent successfully via Hostinger SMTP');
        return { success: true, deliveredVia: 'smtp' };
    }
    catch (err) {
        logger.error({ err: err.message, to: cleanEmail }, '[EmailService] Nodemailer dispatch failed');
        return { success: false, deliveredVia: 'smtp', error: err.message };
    }
};
import { sendFast2SmsOtp } from './smsService.js';
/**
 * Dispatches 6-digit Email Verification OTP for Student Registration using EJS + Nodemailer
 */
export const sendSignupOtpEmail = async (toEmail, studentName, otp) => {
    const mailer = getEmailTransporter();
    const cleanEmail = toEmail.trim().toLowerCase();
    const displayName = studentName?.trim() || 'Aspirant';
    const currentYear = new Date().getFullYear();
    if (!mailer) {
        if (env.NODE_ENV === 'production') {
            logger.error('[EmailService] Refusing console signup OTP fallback in production (SMTP_PASS not configured)');
            return { success: false, deliveredVia: 'console', error: 'Email delivery service is not configured.' };
        }
        console.log('\n======================================================');
        console.log(`[DEV SIGNUP OTP DISPATCH] DK Academy JEE Registration`);
        console.log(`Recipient : ${cleanEmail} (${displayName})`);
        console.log(`OTP Code  : >>> ${otp} <<< (Valid for 10 minutes)`);
        console.log('======================================================\n');
        return { success: true, deliveredVia: 'console' };
    }
    try {
        const candidateTemplatePaths = [
            path.join(__dirname, '../templates/signupOtpEmail.ejs'),
            path.join(process.cwd(), 'backend', 'src', 'templates', 'signupOtpEmail.ejs'),
            path.join(process.cwd(), 'src', 'templates', 'signupOtpEmail.ejs')
        ];
        const templatePath = candidateTemplatePaths.find((p) => fs.existsSync(p));
        const htmlBody = templatePath
            ? await ejs.renderFile(templatePath, {
                studentName: displayName,
                otp,
                currentYear
            })
            : ejs.render(`<div style="font-family:sans-serif;padding:24px;"><h2>DK Academy JEE</h2><p>Hello <strong><%= studentName %></strong>,</p><p>Your registration OTP is: <strong style="font-size:24px;letter-spacing:4px;"><%= otp %></strong> (valid for 10 minutes).</p></div>`, { studentName: displayName, otp });
        const fromName = env.SMTP_FROM_NAME || 'DK Academy JEE';
        const fromEmail = env.SMTP_FROM || env.SMTP_USER || 'info@dkacademyjee.com';
        await mailer.sendMail({
            from: `"${fromName}" <${fromEmail}>`,
            to: cleanEmail,
            subject: `${otp} is your DK Academy JEE registration OTP`,
            text: `Hello ${displayName},\n\nYour 6-digit OTP to create your DK Academy JEE account is: ${otp}\n\nThis code expires in 10 minutes.\n\nDK Academy JEE`,
            html: htmlBody
        });
        logger.info({ to: cleanEmail }, '[EmailService] Signup OTP email sent via Nodemailer + EJS');
        return { success: true, deliveredVia: 'smtp' };
    }
    catch (err) {
        logger.error({ err: err.message, to: cleanEmail }, '[EmailService] Signup OTP dispatch failed');
        return { success: false, deliveredVia: 'smtp', error: err.message };
    }
};
/**
 * Dispatches SMS OTP via Fast2SMS
 */
export const sendSmsOtp = async (phone, otp) => {
    const res = await sendFast2SmsOtp(phone, otp);
    return res.success;
};

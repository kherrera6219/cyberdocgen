import { logger } from '../utils/logger';

const RESEND_API_URL = 'https://api.resend.com/emails';
const EMAIL_FETCH_TIMEOUT_MS = 15_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
const MAX_RETRY_ATTEMPTS = 3;

interface EmailRequest {
  to: string;
  subject: string;
  html: string;
  text: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryDelayMs(attempt: number): number {
  const baseMs = process.env.NODE_ENV === 'test' ? 10 : 250;
  const exponential = Math.min(5_000, baseMs * Math.pow(2, attempt));
  const jitter = 0.5 + Math.random() * 0.5;
  return Math.round(exponential * jitter);
}

async function sendEmail(request: EmailRequest): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.RESEND_FROM_EMAIL || 'no-reply@cyberdocgen.local';

  if (!apiKey) {
    logger.info('Email delivery skipped (RESEND_API_KEY not configured)', {
      to: request.to,
      subject: request.subject,
    });
    return false;
  }

  const payload = JSON.stringify({
    from: fromEmail,
    to: request.to,
    subject: request.subject,
    html: request.html,
    text: request.text,
  });

  for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(RESEND_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: payload,
        signal: AbortSignal.timeout(EMAIL_FETCH_TIMEOUT_MS),
      });

      if (response.ok) {
        return true;
      }

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < MAX_RETRY_ATTEMPTS) {
        const delayMs = getRetryDelayMs(attempt);
        logger.warn?.('Email delivery received transient HTTP status; retrying with backoff', {
          status: response.status,
          attempt: attempt + 1,
          delayMs,
        });
        await sleep(delayMs);
        continue;
      }

      const errorText = await response.text();
      logger.error('Email delivery failed', { status: response.status, error: errorText });
      return false;
    } catch (error) {
      if (attempt < MAX_RETRY_ATTEMPTS) {
        const delayMs = getRetryDelayMs(attempt);
        logger.warn?.('Email delivery encountered network/timeout error; retrying with backoff', {
          attempt: attempt + 1,
          delayMs,
          error: error instanceof Error ? error.message : String(error),
        });
        await sleep(delayMs);
        continue;
      }

      logger.error('Email delivery error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  return false;
}

export async function sendVerificationEmail(email: string, verificationUrl: string): Promise<boolean> {
  const subject = 'Verify your CyberDocGen account';
  const text = `Verify your email address by visiting: ${verificationUrl}`;
  const html = `
    <p>Welcome to CyberDocGen!</p>
    <p>Please verify your email address by clicking the link below:</p>
    <p><a href="${verificationUrl}">Verify email</a></p>
    <p>If you did not create this account, you can ignore this message.</p>
  `;

  return sendEmail({ to: email, subject, text, html });
}

export async function sendPasswordResetEmail(email: string, resetUrl: string): Promise<boolean> {
  const subject = 'Reset your CyberDocGen password';
  const text = `Reset your password using this link: ${resetUrl}`;
  const html = `
    <p>We received a request to reset your password.</p>
    <p>Use the link below to set a new password:</p>
    <p><a href="${resetUrl}">Reset password</a></p>
    <p>If you did not request this, you can safely ignore this email.</p>
  `;

  return sendEmail({ to: email, subject, text, html });
}

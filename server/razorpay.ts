import crypto from 'crypto';
import Razorpay from 'razorpay';
import { config, isRazorpayConfigured } from './config';

export const MIN_RAZORPAY_AMOUNT_PAISE = 100;

export class RazorpayServiceError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'RazorpayServiceError';
    this.statusCode = statusCode;
  }
}

let razorpayClient: Razorpay | null = null;

if (isRazorpayConfigured()) {
  razorpayClient = new Razorpay({
    key_id: config.razorpay.keyId,
    key_secret: config.razorpay.keySecret,
  });
}

export function getRazorpayClient(): Razorpay | null {
  if (!razorpayClient && isRazorpayConfigured()) {
    razorpayClient = new Razorpay({
      key_id: config.razorpay.keyId,
      key_secret: config.razorpay.keySecret,
    });
  }
  return razorpayClient;
}

export interface StandardRazorpayOrderResult {
  order_id: string;
  amount: number;
  currency: string;
  receipt: string;
  key_id: string;
}

export interface GatewayOrderResult {
  gateway_order_id: string;
  amount: number;
  amount_paise: number;
  currency: string;
  provider: 'razorpay' | 'hmac_secure';
  razorpay_key_id?: string;
  signature_token?: string;
  timestamp: number;
}

function isRazorpayAuthError(err: any): boolean {
  const statusCode = Number(err?.statusCode || err?.status || 0);
  const description = String(err?.error?.description || err?.message || '').toLowerCase();
  return (
    statusCode === 401 ||
    description.includes('authentication failed') ||
    description.includes('invalid key') ||
    description.includes('unauthorized')
  );
}

/**
 * Creates a Razorpay order via the official Razorpay Orders API.
 * Validates amount >= 100 paise and maps auth failures to 401 and API failures to 500.
 */
export async function createRazorpayOrder(params: {
  amountPaise: number;
  currency?: string;
  receipt?: string;
  notes?: Record<string, string>;
}): Promise<StandardRazorpayOrderResult> {
  const { amountPaise, notes } = params;

  if (!Number.isInteger(amountPaise) || amountPaise < MIN_RAZORPAY_AMOUNT_PAISE) {
    throw new RazorpayServiceError(
      400,
      `Invalid amount. Minimum order amount is ${MIN_RAZORPAY_AMOUNT_PAISE} paise (₹1.00).`
    );
  }

  const currency = String(params.currency || 'INR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new RazorpayServiceError(400, 'Invalid currency code. Expected a 3-letter ISO code such as INR.');
  }

  const client = getRazorpayClient();
  if (!client) {
    throw new RazorpayServiceError(
      401,
      'Razorpay credentials (RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET) are not configured on the server.'
    );
  }

  const sanitizedReceipt = String(params.receipt || `rcpt_${Date.now()}`)
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 40) || `rcpt_${Date.now()}`;

  try {
    const rzpOrder = await client.orders.create({
      amount: amountPaise,
      currency,
      receipt: sanitizedReceipt,
      ...(notes ? { notes } : {}),
    });

    return {
      order_id: rzpOrder.id,
      amount: Number(rzpOrder.amount),
      currency: rzpOrder.currency || currency,
      receipt: rzpOrder.receipt || sanitizedReceipt,
      key_id: config.razorpay.keyId,
    };
  } catch (err: any) {
    console.error('[RAZORPAY_CREATE_ORDER_ERROR]', err);
    if (isRazorpayAuthError(err)) {
      throw new RazorpayServiceError(
        401,
        'Razorpay authentication failed. Verify RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.'
      );
    }
    throw new RazorpayServiceError(
      500,
      `Razorpay order creation failed: ${err?.error?.description || err?.message || 'Gateway error'}`
    );
  }
}

/**
 * Verifies a Razorpay Standard Checkout signature using HMAC-SHA256(order_id + "|" + payment_id, KEY_SECRET).
 * Uses explicit buffer length check + timingSafeEqual to prevent timing leaks and length exceptions.
 */
export function verifyRazorpayPaymentSignature(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}): { valid: boolean; reason?: string } {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = params;

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return {
      valid: false,
      reason: 'Missing required payment fields: razorpay_order_id, razorpay_payment_id, and razorpay_signature.',
    };
  }

  if (!config.razorpay.keySecret) {
    return {
      valid: false,
      reason: 'Razorpay key secret is not configured on the server.',
    };
  }

  const expectedSignature = crypto
    .createHmac('sha256', config.razorpay.keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  const expectedBuffer = Buffer.from(expectedSignature, 'utf-8');
  const providedBuffer = Buffer.from(razorpaySignature.trim(), 'utf-8');

  if (expectedBuffer.length !== providedBuffer.length) {
    return { valid: false, reason: 'Invalid Razorpay cryptographic payment signature.' };
  }

  const isValid = crypto.timingSafeEqual(expectedBuffer, providedBuffer);
  if (!isValid) {
    return { valid: false, reason: 'Invalid Razorpay cryptographic payment signature.' };
  }

  return { valid: true };
}

/**
 * Creates an authoritative server-side payment order (reuses createRazorpayOrder when configured).
 */
export async function createServerPaymentOrder(
  orderId: string,
  amount: number
): Promise<GatewayOrderResult> {
  const amountInPaise = Math.round(amount * 100);
  if (!Number.isFinite(amount) || amountInPaise < MIN_RAZORPAY_AMOUNT_PAISE) {
    throw new RazorpayServiceError(
      400,
      `Invalid payment amount. Minimum amount is ₹1.00 (${MIN_RAZORPAY_AMOUNT_PAISE} paise).`
    );
  }

  const timestamp = Date.now();

  if (isRazorpayConfigured()) {
    const rzpOrder = await createRazorpayOrder({
      amountPaise: amountInPaise,
      currency: 'INR',
      receipt: `rcpt_${orderId.slice(-16)}`,
      notes: {
        printease_order_id: orderId,
      },
    });

    return {
      gateway_order_id: rzpOrder.order_id,
      amount,
      amount_paise: rzpOrder.amount,
      currency: rzpOrder.currency,
      provider: 'razorpay',
      razorpay_key_id: rzpOrder.key_id,
      timestamp,
    };
  }

  // Fallback to server HMAC token order only when Razorpay credentials are not configured
  const fallbackGatewayOrderId = `order_${crypto.randomBytes(8).toString('hex')}`;
  const payload = `${orderId}|${amount.toFixed(2)}|${fallbackGatewayOrderId}|${timestamp}`;
  const signatureToken = crypto.createHmac('sha256', config.jwtSecret).update(payload).digest('hex');

  return {
    gateway_order_id: fallbackGatewayOrderId,
    amount,
    amount_paise: amountInPaise,
    currency: 'INR',
    provider: 'hmac_secure',
    signature_token: signatureToken,
    timestamp,
  };
}

/**
 * Server-side payment signature verification.
 * Never trusts client-reported payment success without verifying the cryptographic HMAC signature.
 */
export function verifyServerPaymentSignature(params: {
  orderId: string;
  amount: number;
  gatewayOrderId: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  signatureToken?: string;
  timestamp?: number;
}): { valid: boolean; reason?: string } {
  const { orderId, amount, gatewayOrderId, razorpayPaymentId, razorpaySignature, signatureToken, timestamp } =
    params;

  // 1. When Razorpay is configured, always require a valid Razorpay HMAC-SHA256 signature
  if (isRazorpayConfigured() || razorpayPaymentId || razorpaySignature) {
    return verifyRazorpayPaymentSignature({
      razorpayOrderId: gatewayOrderId,
      razorpayPaymentId: razorpayPaymentId || '',
      razorpaySignature: razorpaySignature || '',
    });
  }

  // 2. Fallback: Validate HMAC token issued by PrintEase server when Razorpay is not configured
  if (signatureToken && timestamp) {
    const ageMs = Date.now() - timestamp;
    if (ageMs < 0 || ageMs > 30 * 60 * 1000) {
      return { valid: false, reason: 'Payment token has expired. Please initiate payment again.' };
    }

    const expectedPayload = `${orderId}|${amount.toFixed(2)}|${gatewayOrderId}|${timestamp}`;
    const expectedSignature = crypto.createHmac('sha256', config.jwtSecret).update(expectedPayload).digest('hex');

    const signatureBuffer = Buffer.from(signatureToken, 'utf-8');
    const expectedBuffer = Buffer.from(expectedSignature, 'utf-8');

    if (signatureBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
      return { valid: true };
    }
    return { valid: false, reason: 'Payment signature token mismatch. Untrusted amount or tampered order.' };
  }

  return { valid: false, reason: 'Missing signature verification tokens.' };
}

/**
 * Verifies Razorpay Webhook Signature
 */
export function verifyRazorpayWebhook(rawBody: string | Buffer, signature: string): boolean {
  if (!config.razorpay.webhookSecret) {
    return false;
  }
  const expectedSignature = crypto
    .createHmac('sha256', config.razorpay.webhookSecret)
    .update(rawBody)
    .digest('hex');

  const expectedBuffer = Buffer.from(expectedSignature, 'utf-8');
  const signatureBuffer = Buffer.from(signature, 'utf-8');

  if (expectedBuffer.length !== signatureBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuffer, signatureBuffer);
}

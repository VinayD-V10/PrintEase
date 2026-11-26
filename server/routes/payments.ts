import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import {
  MIN_RAZORPAY_AMOUNT_PAISE,
  RazorpayServiceError,
  createRazorpayOrder,
  createServerPaymentOrder,
  verifyRazorpayPaymentSignature,
  verifyServerPaymentSignature,
  verifyRazorpayWebhook,
} from '../razorpay';
import { getSupabaseAdmin } from '../supabase';
import { isSupabaseConfigured } from '../config';
import { optionalAuth, AuthenticatedRequest } from '../middleware/auth';
import { getInMemoryOrderById } from './orders';
import { Order, PaymentTransaction } from '../../src/types/printease';

const router = Router();

// Cache of processed webhook event IDs to guarantee idempotency
const processedWebhookEvents = new Set<string>();

// Strict allowlist for order identifiers to prevent filter injection in database queries
const SAFE_ORDER_ID_REGEX = /^[a-zA-Z0-9_-]{1,80}$/;

function isSafeOrderId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ORDER_ID_REGEX.test(value.trim());
}

async function findOrderById(orderId: string): Promise<any | null> {
  if (!isSafeOrderId(orderId)) {
    return null;
  }

  const cleanId = orderId.trim();

  if (isSupabaseConfigured()) {
    const supabase = getSupabaseAdmin();

    const { data: byOrderId } = await supabase
      .from('orders')
      .select('*')
      .eq('order_id', cleanId)
      .maybeSingle();

    if (byOrderId) {
      return byOrderId;
    }

    const { data: byPrimaryId } = await supabase
      .from('orders')
      .select('*')
      .eq('id', cleanId)
      .maybeSingle();

    if (byPrimaryId) {
      return byPrimaryId;
    }
  }

  return getInMemoryOrderById(cleanId);
}

async function recordVerifiedPaymentAndMarkPaid(params: {
  req: AuthenticatedRequest;
  orderId: string;
  amount: number;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  paymentMethod: string;
}): Promise<{ order: Order; payment: PaymentTransaction }> {
  const { req, orderId, amount, gatewayOrderId, gatewayPaymentId, paymentMethod } = params;
  const txnRef = `TXN_${Date.now()}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();

  const safeOrderId = isSafeOrderId(orderId) ? orderId.trim() : gatewayOrderId;
  const normalizedAmount = Number.isFinite(amount) && amount > 0 ? amount : 0;

  const paymentRecord: PaymentTransaction = {
    id: `pay_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    order_id: safeOrderId,
    system_order_id: safeOrderId,
    amount: normalizedAmount,
    currency: 'INR',
    gateway_order_id: gatewayOrderId,
    gateway_payment_id: gatewayPaymentId,
    transaction_reference: txnRef,
    payment_method: paymentMethod || 'Razorpay',
    payment_status: 'SUCCESS',
    signature_verified: true,
    created_at: now,
  };

  let updatedOrder: Order | null = null;

  if (isSupabaseConfigured() && isSafeOrderId(orderId)) {
    try {
      const supabase = getSupabaseAdmin();
      const existingOrder = await findOrderById(orderId);
      const authoritativeAmount =
        existingOrder && Number(existingOrder.price_breakdown?.final_total) > 0
          ? Number(existingOrder.price_breakdown.final_total)
          : normalizedAmount;

      paymentRecord.amount = authoritativeAmount;

      // 1. Record payment in payments table
      await supabase.from('payments').insert({
        id: paymentRecord.id,
        order_id: paymentRecord.order_id,
        user_id: req.user?.id || null,
        amount: paymentRecord.amount,
        currency: paymentRecord.currency,
        gateway_order_id: paymentRecord.gateway_order_id,
        gateway_payment_id: paymentRecord.gateway_payment_id,
        transaction_reference: paymentRecord.transaction_reference,
        payment_method: paymentRecord.payment_method,
        status: 'SUCCESS',
        signature_verified: true,
        created_at: now,
      });

      // 2. Mark order as PAID in orders table using exact primary/order key match
      if (existingOrder?.id) {
        const { data: orderData } = await supabase
          .from('orders')
          .update({
            payment_status: 'PAID',
            order_status: 'PAID',
            payment_id: paymentRecord.gateway_payment_id,
            payment_method: paymentRecord.payment_method,
            transaction_reference: paymentRecord.transaction_reference,
            updated_at: now,
          })
          .eq('id', existingOrder.id)
          .select()
          .single();

        if (orderData) {
          updatedOrder = orderData;
        }
      }

      // 3. Notify owner of new paid order
      await supabase.from('notifications').insert({
        id: `notif_${Date.now()}`,
        recipient_role: 'owner',
        order_id: paymentRecord.order_id,
        title: `New Paid Order #${paymentRecord.order_id}`,
        message: `Received ₹${paymentRecord.amount} via ${paymentRecord.payment_method}. Ready for printing queue.`,
        type: 'order_new',
        read: false,
        created_at: now,
      });
    } catch (dbErr) {
      console.warn('[DB_PAYMENT_UPDATE_WARNING]', dbErr);
    }
  }

  if (!updatedOrder) {
    updatedOrder = {
      id: `ord_${safeOrderId}`,
      order_id: safeOrderId,
      customer_name: req.user?.name || 'Student Customer',
      customer_email: req.user?.email || 'customer@printease.com',
      customer_phone: req.user?.phone || '',
      file_id: 'doc_verified',
      file_name: 'document.pdf',
      file_size: 1024000,
      mime_type: 'application/pdf',
      page_count: 10,
      options: {
        paper_size: 'A4',
        color_type: 'BW',
        side_type: 'SINGLE',
        copies: 1,
        orientation: 'PORTRAIT',
        binding_type: 'NONE',
        lamination: false,
        urgency: 'NORMAL',
        collection_type: 'PICKUP',
      },
      price_breakdown: {
        page_count: 10,
        copies: 1,
        sheets_per_copy: 10,
        total_sheets: 10,
        rate_per_page: 1.0,
        printing_cost: paymentRecord.amount,
        binding_cost: 0,
        lamination_cost: 0,
        stapling_cost: 0,
        urgency_cost: 0,
        delivery_cost: 0,
        discount: 0,
        final_total: paymentRecord.amount,
        locked_at: now,
      },
      price_locked: true,
      payment_status: 'PAID',
      order_status: 'PAID',
      payment_id: paymentRecord.gateway_payment_id,
      payment_method: paymentRecord.payment_method,
      transaction_reference: txnRef,
      pickup_code: String(crypto.randomInt(1000, 9999)),
      created_at: now,
      updated_at: now,
    };
  }

  return { order: updatedOrder, payment: paymentRecord };
}

/**
 * POST /api/create-order
 * Standard Razorpay Web Checkout order creation endpoint.
 * Request body: { amount (in paise, >= 100), currency?, receipt?, order_id? }
 * Response: { order_id, amount, currency, receipt, key_id }
 */
export async function createStandardOrderHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { amount, currency = 'INR', receipt, order_id } = req.body || {};

    let amountPaise = Number(amount);

    // If a stored PrintEase order_id is provided and exists in DB, use its authoritative server total
    if (order_id) {
      if (!isSafeOrderId(order_id)) {
        res.status(400).json({ error: 'Invalid order_id format.' });
        return;
      }
      const existingOrder = await findOrderById(order_id);
      if (existingOrder && Number(existingOrder.price_breakdown?.final_total) > 0) {
        amountPaise = Math.round(Number(existingOrder.price_breakdown.final_total) * 100);
      }
    }

    if (!Number.isFinite(amountPaise) || !Number.isInteger(amountPaise) || amountPaise < MIN_RAZORPAY_AMOUNT_PAISE) {
      res.status(400).json({
        error: `Amount must be an integer of at least ${MIN_RAZORPAY_AMOUNT_PAISE} paise (₹1.00).`,
      });
      return;
    }

    const rzpOrder = await createRazorpayOrder({
      amountPaise,
      currency: typeof currency === 'string' ? currency : 'INR',
      receipt: typeof receipt === 'string' && receipt.trim() ? receipt.trim() : order_id ? `rcpt_${order_id}` : undefined,
      notes: order_id ? { printease_order_id: String(order_id) } : undefined,
    });

    res.json({
      order_id: rzpOrder.order_id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      receipt: rzpOrder.receipt,
      key_id: rzpOrder.key_id,
    });
  } catch (err: any) {
    if (err instanceof RazorpayServiceError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    console.error('[CREATE_ORDER_ERROR]', err);
    res.status(500).json({ error: err?.message || 'Failed to create Razorpay order.' });
  }
}

/**
 * POST /api/verify-payment
 * Standard Razorpay Web Checkout HMAC-SHA256 signature verification endpoint.
 * Request body: { razorpay_order_id, razorpay_payment_id, razorpay_signature, order_id?, amount?, payment_method? }
 */
export async function verifyStandardPaymentHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      order_id,
      amount,
      payment_method,
    } = req.body || {};

    if (
      typeof razorpay_order_id !== 'string' ||
      !razorpay_order_id.trim() ||
      typeof razorpay_payment_id !== 'string' ||
      !razorpay_payment_id.trim() ||
      typeof razorpay_signature !== 'string' ||
      !razorpay_signature.trim()
    ) {
      res.status(400).json({
        success: false,
        verified: false,
        error: 'Missing required fields: razorpay_order_id, razorpay_payment_id, and razorpay_signature.',
      });
      return;
    }

    const verification = verifyRazorpayPaymentSignature({
      razorpayOrderId: razorpay_order_id.trim(),
      razorpayPaymentId: razorpay_payment_id.trim(),
      razorpaySignature: razorpay_signature.trim(),
    });

    if (!verification.valid) {
      console.warn(`[PAYMENT_SIGNATURE_MISMATCH] Razorpay order ${razorpay_order_id}: ${verification.reason}`);
      res.status(400).json({
        success: false,
        verified: false,
        error: verification.reason || 'Payment signature verification failed.',
      });
      return;
    }

    const { order, payment } = await recordVerifiedPaymentAndMarkPaid({
      req,
      orderId: typeof order_id === 'string' && order_id.trim() ? order_id.trim() : razorpay_order_id.trim(),
      amount: Number(amount) || 0,
      gatewayOrderId: razorpay_order_id.trim(),
      gatewayPaymentId: razorpay_payment_id.trim(),
      paymentMethod: typeof payment_method === 'string' && payment_method.trim() ? payment_method.trim() : 'Razorpay',
    });

    res.json({
      success: true,
      verified: true,
      message: 'Payment verified successfully.',
      razorpay_order_id: razorpay_order_id.trim(),
      razorpay_payment_id: razorpay_payment_id.trim(),
      order,
      payment,
    });
  } catch (err: any) {
    console.error('[VERIFY_PAYMENT_ERROR]', err);
    res.status(500).json({
      success: false,
      verified: false,
      error: err?.message || 'Payment verification failed.',
    });
  }
}

router.post('/create-order', optionalAuth, createStandardOrderHandler);
router.post('/verify-payment', optionalAuth, verifyStandardPaymentHandler);

/**
 * POST /api/payments/create-gateway-order
 * Initiates an authoritative payment order for Razorpay or HMAC payment flows
 */
router.post('/create-gateway-order', optionalAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { order_id, amount } = req.body || {};
    if (!isSafeOrderId(order_id)) {
      res.status(400).json({ error: 'A valid Order ID is required to initiate payment.' });
      return;
    }

    let finalAmount = 0;
    const orderRecord = await findOrderById(order_id);
    if (orderRecord) {
      finalAmount = Number(orderRecord.price_breakdown?.final_total || 0);
    }

    if (!finalAmount && amount !== undefined) {
      finalAmount = Number(amount);
    }

    if (!Number.isFinite(finalAmount) || Math.round(finalAmount * 100) < MIN_RAZORPAY_AMOUNT_PAISE) {
      res.status(400).json({ error: 'Invalid order amount. Minimum payable amount is ₹1.00 (100 paise).' });
      return;
    }

    const gatewayOrder = await createServerPaymentOrder(order_id.trim(), finalAmount);

    res.json({
      success: true,
      gateway_order: gatewayOrder,
    });
  } catch (err: any) {
    if (err instanceof RazorpayServiceError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    console.error('[CREATE_PAYMENT_ORDER_ERROR]', err);
    res.status(500).json({ error: err?.message || 'Failed to create payment order.' });
  }
});

/**
 * POST /api/payments/verify
 * Cryptographic server-side payment verification
 * Strictly validates against Razorpay or server-issued HMAC signatures.
 * Never trusts frontend payment success claims.
 */
router.post('/verify', optionalAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const {
      order_id,
      amount,
      gateway_order_id,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      signature_token,
      payment_method,
      timestamp,
    } = req.body || {};

    const resolvedGatewayOrderId = String(gateway_order_id || razorpay_order_id || '').trim();

    if (!isSafeOrderId(order_id) || !resolvedGatewayOrderId) {
      res.status(400).json({ error: 'Missing order ID or gateway reference for verification.' });
      return;
    }

    const verification = verifyServerPaymentSignature({
      orderId: order_id.trim(),
      amount: Number(amount),
      gatewayOrderId: resolvedGatewayOrderId,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      signatureToken: signature_token,
      timestamp: Number(timestamp),
    });

    if (!verification.valid) {
      console.warn(`[PAYMENT_FRAUD_PREVENTED] Untrusted payment for order ${order_id}: ${verification.reason}`);
      res.status(400).json({
        success: false,
        verified: false,
        error: verification.reason || 'Server payment verification failed. Untrusted or tampered transaction.',
      });
      return;
    }

    const { order, payment } = await recordVerifiedPaymentAndMarkPaid({
      req,
      orderId: order_id.trim(),
      amount: Number(amount),
      gatewayOrderId: resolvedGatewayOrderId,
      gatewayPaymentId: razorpay_payment_id || `pay_${Date.now()}`,
      paymentMethod: payment_method || 'Online Payment',
    });

    res.json({
      success: true,
      verified: true,
      message: 'Payment verified successfully.',
      order,
      payment,
    });
  } catch (err: any) {
    console.error('[PAYMENT_VERIFY_ERROR]', err);
    res.status(500).json({ error: err?.message || 'Payment verification failed.' });
  }
});

/**
 * POST /api/payments/webhook
 * Razorpay Webhook endpoint with HMAC verification and idempotency protection
 */
router.post('/webhook', async (req: Request, res: Response) => {
  try {
    const signature = req.headers['x-razorpay-signature'] as string;
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);

    if (!signature || !verifyRazorpayWebhook(rawBody, signature)) {
      console.warn('[WEBHOOK_WARNING] Received unauthorized or invalid webhook payload.');
      res.status(400).json({ error: 'Invalid webhook signature.' });
      return;
    }

    const event = req.body;
    const eventId = event?.event_id || req.headers['x-razorpay-event-id'];

    if (eventId && processedWebhookEvents.has(String(eventId))) {
      // Idempotency check: event already processed
      res.json({ status: 'duplicate_ignored' });
      return;
    }
    if (eventId) {
      processedWebhookEvents.add(String(eventId));
    }

    // Process payment captured event
    if (event.event === 'payment.captured' || event.event === 'order.paid') {
      const paymentEntity = event.payload?.payment?.entity;
      const printeaseOrderId = paymentEntity?.notes?.printease_order_id;

      if (isSafeOrderId(printeaseOrderId) && isSupabaseConfigured()) {
        const supabase = getSupabaseAdmin();
        await supabase
          .from('orders')
          .update({
            payment_status: 'PAID',
            order_status: 'PAID',
            payment_id: paymentEntity.id,
            updated_at: new Date().toISOString(),
          })
          .eq('order_id', printeaseOrderId.trim());
      }
    }

    res.json({ status: 'ok', received: true });
  } catch (err: any) {
    console.error('[WEBHOOK_ERROR]', err);
    res.status(500).json({ error: 'Webhook processing error' });
  }
});

export default router;

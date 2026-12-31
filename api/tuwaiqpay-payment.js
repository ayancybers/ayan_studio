import crypto from 'node:crypto';
import { PACKAGES, calculatePricing, getPricingConfig, isPackageAvailable } from '../lib/pricing.js';
import { isValidShootDate, isValidGccPhone, normalizeGccPhone } from '../lib/booking.js';
import { sendDiscordErrorAlert, sendDiscordSecurityAlert } from '../lib/server/discord-alerts.js';
import {
  createTuwaiqPayBill,
  getTuwaiqPaySupportedMethods,
  isTuwaiqPayReady,
  openTuwaiqPayReceipt
} from '../lib/server/tuwaiqpay.js';

const ALLOWED_CARS = new Set(['جيب', 'سيدان', 'كوبيه', 'سيارة فاخرة', 'Jeep', 'Sedan', 'Coupe', 'Luxury Car', 'SUV', 'فاخر / رياضي', 'Luxury / Sport', 'Luxury / Sports', 'SUV / Jeep', 'فاخر', 'كلاسيك', 'باكب', 'رياضي', 'أخرى', 'Luxury', 'Classic', 'Pickup', 'Sport', 'Other']);
const ALLOWED_REGIONS = new Set(['القطيف', 'سيهات', 'الدمام', 'الخبر', 'حفر الباطن', 'Qatif', 'Saihat', 'Dammam', 'Khobar', 'Hafar Al Batin', 'الجبيل', 'البحرين', 'الكويت', 'Jubail', 'Bahrain', 'Kuwait']);
const RATE_LIMIT = globalThis.__ayanTuwaiqRateLimit || new Map();
globalThis.__ayanTuwaiqRateLimit = RATE_LIMIT;

const PAYMENT_METHODS = Object.freeze({
  tuwaiqpay_mada: { codes: ['MADA'], pricingMethod: 'tuwaiqpay_mada', label: 'mada' },
  tuwaiqpay_visa_local: { codes: ['VISA', 'MASTER'], pricingMethod: 'tuwaiqpay_visa_local', label: 'Visa / Mastercard - Saudi issued' },
  tuwaiqpay_visa_international: { codes: ['VISA', 'MASTER'], pricingMethod: 'tuwaiqpay_visa_international', label: 'Visa / Mastercard - international' },
  tuwaiqpay_amex: { codes: ['AMEX'], pricingMethod: 'tuwaiqpay_amex', label: 'American Express' },
  tuwaiqpay_apple_pay: { codes: ['APPLE_PAY'], pricingMethod: 'tuwaiqpay_apple_pay', label: 'Apple Pay' },
  tuwaiqpay_stc_pay: { codes: ['STC_PAY'], pricingMethod: 'tuwaiqpay_stc_pay', label: 'STC Pay' }
});

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (req.method === 'GET') {
    if (String(req.query?.config || '') === '1') return getPaymentConfig(res);
    return verifyReceipt(req, res);
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const requestId = makeRequestId();
  if (!sameOrigin(req)) {
    await sendDiscordSecurityAlert({ req, event: 'Blocked cross-origin payment request', requestId, status: 403, severity: 'HIGH' });
    return res.status(403).json({ error: 'Forbidden origin', requestId });
  }
  if (!isTuwaiqPayReady()) {
    await sendDiscordErrorAlert({ provider: 'TuwaiqPay', action: 'Payment configuration unavailable', requestId, status: 503 });
    return res.status(503).json({ error: 'TuwaiqPay payment, webhook, and invoice settings are not complete yet.', requestId });
  }

  const body = parseBody(req);
  if (String(body.website || '').trim()) {
    await sendDiscordSecurityAlert({ req, event: 'Payment honeypot was triggered', requestId, status: 400, severity: 'HIGH' });
    return res.status(400).json({ error: 'Invalid request', requestId });
  }

  const name = limit(body.name, 80);
  const email = limit(String(body.email || '').trim().toLowerCase(), 160);
  const packageKey = limit(body.packageKey, 20);
  const paymentMethod = limit(body.paymentMethod, 50);
  const carType = limit(body.carType, 40);
  const shootRegion = limit(body.shootRegion, 60);
  const preferredAt = limit(String(body.preferredAt || '').trim(), 10);
  const lang = body.lang === 'en' ? 'en' : 'ar';
  const couponCode = limit(String(body.couponCode || '').trim().toLowerCase(), 40);
  const phone = normalizeGccPhone(body.phone);
  const method = PAYMENT_METHODS[paymentMethod];

  if (!name || !email || !packageKey || !paymentMethod || !carType || !shootRegion || !preferredAt || !phone) {
    return res.status(400).json({ error: 'Missing required booking details', requestId });
  }
  if (!isValidShootDate(preferredAt)) return res.status(400).json({ error: 'Choose a future shoot date.', requestId });
  if (!isPackageAvailable(packageKey) || !ALLOWED_CARS.has(carType) || !ALLOWED_REGIONS.has(shootRegion)) {
    return res.status(400).json({ error: 'Invalid booking option', requestId });
  }
  if (!isValidGccPhone(phone)) return res.status(400).json({ error: 'Invalid Gulf mobile number', requestId });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address', requestId });
  if (body.termsAgreement !== true) return res.status(400).json({ error: 'Terms and conditions must be accepted before payment.', requestId });
  if (!method) return res.status(400).json({ error: 'Choose a supported TuwaiqPay payment method.', requestId });

  const configuredMethods = new Set(getTuwaiqPaySupportedMethods());
  const supportedPaymentMethods = method.codes.filter((code) => configuredMethods.has(code));
  if (!supportedPaymentMethods.length) return res.status(400).json({ error: 'This payment method is not enabled for the merchant account.', requestId });

  const ip = getClientIp(req);
  const now = Date.now();
  const last = RATE_LIMIT.get(ip) || 0;
  if (now - last < 15000) {
    await sendDiscordSecurityAlert({ req, event: 'Payment rate limit exceeded', requestId, status: 429, severity: 'MEDIUM' });
    return res.status(429).json({ error: 'Please wait before starting another payment.', requestId });
  }
  RATE_LIMIT.set(ip, now);
  cleanupRateLimit(now);

  let pricing;
  try { pricing = calculatePricing(packageKey, method.pricingMethod, couponCode); }
  catch (_) { return res.status(400).json({ error: 'Invalid coupon code', requestId }); }
  const pkg = PACKAGES[packageKey];
  const phoneWithCountryCode = `+${phone}`;
  const packageName = lang === 'en' ? pkg.en : pkg.ar;
  const description = [
    'Ayan Photography',
    packageName,
    method.label,
    String(carType).slice(0, 25),
    String(shootRegion).slice(0, 25),
    lang,
    preferredAt,
    pricing.couponCode
  ].join(' | ').slice(0, 180);
  const baseUrl = getBaseUrl(req);
  const billPayload = {
    actionDateInDays: 3,
    amount: pricing.total,
    currencyId: 1,
    supportedPaymentMethods,
    description,
    customerName: name,
    customerMobilePhone: phoneWithCountryCode,
    customerEmail: email,
    includeVat: false,
    continueWithMaxCharge: false,
    returnUrl: `${baseUrl}/payment-success?provider=tuwaiqpay`
  };

  try {
    const bill = await createTuwaiqPayBill(billPayload);
    return res.status(200).json({
      success: true,
      provider: 'tuwaiqpay',
      requestId,
      transactionId: bill.transactionId,
      merchantTransactionId: bill.merchantTransactionId,
      billId: bill.billId || '',
      redirectUrl: bill.link,
      paymentMethod,
      subtotal: pricing.subtotal,
      couponCode: pricing.couponCode,
      couponDiscount: pricing.couponDiscount,
      paymentFee: pricing.paymentFee,
      paymentFeePercent: pricing.paymentFeePercent,
      paymentFeeFixed: pricing.paymentFeeFixed,
      total: pricing.total,
      amount: pricing.total
    });
  } catch (error) {
    console.error('TuwaiqPay bill creation failed', {
      requestId,
      packageKey,
      paymentMethod,
      amount: pricing.total,
      error: error?.message || String(error)
    });
    await sendDiscordErrorAlert({ provider: 'TuwaiqPay', action: 'Create checkout bill', requestId, status: 502, error });
    return res.status(502).json({ error: 'Unable to prepare TuwaiqPay checkout. Please try again.', requestId });
  }
}

function getPaymentConfig(res) {
  const config = getPricingConfig();
  const tuwaiqPayMethods = getTuwaiqPaySupportedMethods();
  const tabbySecret = String(process.env.TABBY_SECRET_KEY || '').trim();
  const tabbyMerchantCode = String(process.env.TABBY_MERCHANT_CODE || 'Ayan').trim();
  const tabbyMaintenance = !['false', '0', 'no', 'off'].includes(String(process.env.TABBY_MAINTENANCE || 'true').trim().toLowerCase());
  const tabbyTestMode = tabbySecret.startsWith('sk_test_')
    || ['true', '1', 'yes', 'on'].includes(String(process.env.TABBY_TEST_MODE || '').trim().toLowerCase());
  const paymentTestMode = ['true', '1', 'yes', 'on'].includes(String(process.env.PAYMENT_TEST_MODE || '').trim().toLowerCase());
  return res.status(200).json({
    currency: 'SAR',
    tuwaiqPayConfigured: isTuwaiqPayReady(),
    tuwaiqPayMethods,
    availablePaymentMethods: ['tuwaiqpay', ...(tabbyMaintenance ? [] : ['tabby']), 'tamara'],
    tabbyMaintenance,
    tabbyConfigured: !tabbyMaintenance && Boolean(tabbySecret && tabbyMerchantCode),
    tabbyTestMode,
    tamaraConfigured: Boolean(String(process.env.TAMARA_API_TOKEN || '').trim()),
    testMode: paymentTestMode || (!tabbyMaintenance && tabbyTestMode),
    pricing: config,
    packages: Object.fromEntries(
      Object.entries(PACKAGES).filter(([key]) => isPackageAvailable(key)).map(([key, value]) => [key, { price: value.price, originalPrice: value.originalPrice ?? value.price, discount: value.discount ?? 0, symbol: value.symbol ?? '', ar: value.ar, en: value.en }])
    )
  });
}

function verifyReceipt(req, res) {
  const token = String(req.query?.receipt || '').trim();
  if (!token) return res.status(400).json({ error: 'Missing invoice receipt.' });
  try {
    return res.status(200).json(openTuwaiqPayReceipt(token));
  } catch (error) {
    return res.status(404).json({ error: 'Invoice receipt is invalid or unavailable.' });
  }
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (_) {}
  }
  return {};
}

function limit(value, max) { return String(value ?? '').trim().slice(0, max); }
function getClientIp(req) { return String(req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim(); }
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  const host = String(req.headers.host || '').split(':')[0];
  try { return new URL(origin).hostname === host; } catch (_) { return false; }
}
function getBaseUrl(req) {
  const configured = String(process.env.APP_BASE_URL || '').trim().replace(/\/$/, '');
  if (configured) return configured;
  const protocol = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const host = String(req.headers.host || '').split(',')[0];
  return `${protocol}://${host}`;
}
function makeRequestId() { try { return crypto.randomUUID(); } catch (_) { return `ayan-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; } }
function cleanupRateLimit(now) {
  if (RATE_LIMIT.size < 250) return;
  for (const [key, timestamp] of RATE_LIMIT) if (now - timestamp > 60000) RATE_LIMIT.delete(key);
  while (RATE_LIMIT.size > 1000) RATE_LIMIT.delete(RATE_LIMIT.keys().next().value);
}
function setSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

import crypto from 'node:crypto';
import { authoriseTamaraOrder, boolEnv, getTamaraOrder, normalizeTamaraStatus } from '../lib/server/tamara.js';
import { sendDiscordErrorAlert, sendDiscordSecurityAlert } from '../lib/server/discord-alerts.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const token = String(process.env.TAMARA_NOTIFICATION_TOKEN || '').trim();
  if (!token) {
    await sendDiscordErrorAlert({ provider: 'Tamara', action: 'Webhook configuration unavailable', status: 503 });
    return res.status(503).json({ error: 'Tamara notification token is not configured' });
  }
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!supplied || !verifyJwt(supplied, token)) {
    await sendDiscordSecurityAlert({ req, event: 'Rejected webhook with invalid signature', status: 401, severity: 'HIGH' });
    return res.status(401).json({ error: 'Invalid Tamara notification signature' });
  }
  const body = req.body || {};
  const orderId = String(body.order_id || body.orderId || '').trim();
  if (!orderId) return res.status(400).json({ error: 'Missing order_id' });

  try {
    const event = String(body.event_type || '').trim().toLowerCase();
    if (event === 'order_approved' && boolEnv('TAMARA_AUTO_AUTHORISE', true)) {
      try { await authoriseTamaraOrder(orderId); } catch (error) {
        console.warn('Tamara webhook authorise failed', error?.message || String(error));
        await sendDiscordErrorAlert({ provider: 'Tamara', action: 'Webhook authorisation', requestId: orderId, status: 502, error });
      }
    }
    const order = await getTamaraOrder(orderId);
    return res.status(200).json({ received: true, order_id: orderId, event_type: event, status: normalizeTamaraStatus(order?.status) });
  } catch (error) {
    console.error('Tamara webhook error', { orderId, error: error?.message || String(error) });
    await sendDiscordErrorAlert({ provider: 'Tamara', action: 'Webhook processing', requestId: orderId, status: 500, error });
    return res.status(200).json({ received: true, order_id: orderId });
  }
}

function verifyJwt(token, secret) {
  try {
    if (typeof token !== 'string' || token.length > 8192) return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const header = JSON.parse(decodeBase64Url(parts[0]).toString('utf8'));
    if (header.alg !== 'HS256') return false;
    const claims = JSON.parse(decodeBase64Url(parts[1]).toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== 'Tamara' || !Number.isFinite(claims.exp) || claims.exp <= now) return false;
    if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 30)) return false;
    if (claims.iat !== undefined && (!Number.isFinite(claims.iat) || claims.iat > now + 30)) return false;
    const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
    const actual = decodeBase64Url(parts[2]);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}
function decodeBase64Url(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid base64url segment');
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

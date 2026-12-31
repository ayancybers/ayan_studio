import crypto from 'node:crypto';

const WEBHOOK_KEYS = Object.freeze({
  visits: ['DISCORD_VISIT_WEBHOOK_URL', 'VISIT_DISCORD_WEBHOOK_URL', 'webhookvisit', 'DISCORD_WEBHOOK_URL', 'webhook'],
  booking: ['DISCORD_BOOKING_WEBHOOK_URL', 'BOOKING_DISCORD_WEBHOOK_URL', 'webhookbooking', 'DISCORD_WEBHOOK_Booking', 'DISCORD_WEBHOOK_URL', 'webhook'],
  support: ['DISCORD_SUPPORT_WEBHOOK_URL', 'SUPPORT_DISCORD_WEBHOOK_URL', 'webhooksupport', 'DISCORD_WEBHOOK_URL', 'webhook'],
  security: ['DISCORD_SECURITY_WEBHOOK_URL', 'SECURITY_DISCORD_WEBHOOK_URL', 'DISCORD_ERROR_WEBHOOK_URL', 'DISCORD_WEBHOOK_URL', 'webhook', 'webhookbooking', 'DISCORD_WEBHOOK_Booking']
});

const securityAlertCache = globalThis.__ayanSecurityAlertCache || new Map();
globalThis.__ayanSecurityAlertCache = securityAlertCache;

export async function sendDiscordErrorAlert({ provider = 'Website', action = 'Request failed', requestId = '', status = '', error = '' } = {}) {
  const webhookUrl = getDiscordWebhookUrl('security');
  if (!webhookUrl) return false;

  let webhook;
  try { webhook = new URL(webhookUrl); }
  catch (_) {
    console.error('Discord error alert webhook URL is invalid');
    return false;
  }
  if (webhook.protocol !== 'https:' || !['discord.com', 'discordapp.com'].includes(webhook.hostname)) {
    console.error('Discord error alert webhook must use the official HTTPS Discord host');
    return false;
  }

  const message = redact(error instanceof Error ? `${error.name}: ${error.message}` : error);
  const embed = {
    title: `⚠️ Ayan Photography · ${clip(provider, 80)}`,
    description: clip(message || action, 900),
    color: 0xe0a432,
    fields: [
      { name: 'Action', value: clip(action, 180), inline: true },
      { name: 'HTTP status', value: clip(status || 'Unavailable', 32), inline: true },
      { name: 'Request ID', value: clip(requestId || 'Unavailable', 80), inline: true }
    ],
    timestamp: new Date().toISOString(),
    footer: { text: 'AYAN WEBSITE ERROR MONITOR' }
  };

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) console.error('Discord error alert delivery failed', { status: response.status, requestId });
    return response.ok;
  } catch (deliveryError) {
    console.error('Discord error alert delivery failed', { error: deliveryError?.name || 'Error', requestId });
    return false;
  }
}

export async function sendDiscordSecurityAlert({ req, event = 'Suspicious request', requestId = '', status = 403, severity = 'HIGH', details = '' } = {}) {
  const webhookUrl = getDiscordWebhookUrl('security');
  if (!webhookUrl) return false;
  if (!isDiscordWebhook(webhookUrl)) {
    console.error('Discord security alert webhook must use the official HTTPS Discord host');
    return false;
  }

  const ip = getClientIp(req);
  const fingerprint = crypto.createHash('sha256').update(`${process.env.SECURITY_ALERT_SALT || 'ayan-security'}:${ip}`).digest('hex').slice(0, 12);
  const path = safePath(req?.url || req?.originalUrl || 'unknown');
  const cacheKey = `${event}:${fingerprint}:${path}`;
  const now = Date.now();
  const previous = securityAlertCache.get(cacheKey);
  if (previous && now - previous.time < 60_000) {
    previous.count += 1;
    previous.time = now;
    return false;
  }
  securityAlertCache.set(cacheKey, { time: now, count: 1 });
  if (securityAlertCache.size > 500) {
    for (const [key, entry] of securityAlertCache) if (now - entry.time > 60_000) securityAlertCache.delete(key);
    while (securityAlertCache.size > 1000) securityAlertCache.delete(securityAlertCache.keys().next().value);
  }

  const embed = {
    title: `🚨 AYAN SECURITY · ${clip(severity, 16)}`,
    color: severity === 'CRITICAL' ? 0xc0392b : severity === 'MEDIUM' ? 0xe0a432 : 0xe74c3c,
    fields: [
      { name: 'Suspicious activity', value: clip(event, 180), inline: false },
      { name: 'Endpoint', value: clip(path, 120), inline: true },
      { name: 'HTTP status', value: clip(status, 32), inline: true },
      { name: 'Request ID', value: clip(requestId, 80), inline: true },
      { name: 'IP fingerprint', value: `\`${fingerprint}\``, inline: true },
      { name: 'Details', value: clip(redact(details || 'No extra details'), 500), inline: false }
    ],
    timestamp: new Date().toISOString(),
    footer: { text: 'AYAN WEBSITE SECURITY MONITOR' }
  };

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) console.error('Discord security alert delivery failed', { status: response.status, requestId });
    return response.ok;
  } catch (error) {
    console.error('Discord security alert delivery failed', { error: error?.name || 'Error', requestId });
    return false;
  }
}

export function getDiscordWebhookUrl(category = 'security') {
  const keys = WEBHOOK_KEYS[category] || WEBHOOK_KEYS.security;
  const value = keys.map((key) => String(process.env[key] || '').trim()).find(Boolean) || '';
  return isDiscordWebhook(value) ? value : '';
}

export async function sendDiscordEmbed(category, embed) {
  const webhookUrl = getDiscordWebhookUrl(category);
  if (!webhookUrl) return false;
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) console.error('Discord notification delivery failed', { category, status: response.status });
    return response.ok;
  } catch (error) {
    console.error('Discord notification delivery failed', { category, error: error?.name || 'Error' });
    return false;
  }
}

function redact(value) {
  return String(value || 'Unexpected error')
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b(?:\+?966)?5\d{8}\b/g, '[phone]')
    .replace(/\b(?:sk|pk)_(?:test|live)_[A-Za-z0-9_-]+\b/g, '[API key]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/@everyone|@here/gi, '@\u200beveryone');
}

function clip(value, max) {
  return String(value ?? '').slice(0, max) || 'Unavailable';
}

function getClientIp(req) {
  const headers = req?.headers || {};
  const raw = headers['x-vercel-forwarded-for'] || headers['x-forwarded-for'] || req?.socket?.remoteAddress || 'unknown';
  return String(raw).split(',')[0].trim();
}

function safePath(value) {
  const path = redact(String(value || 'unknown').split('?')[0]).replace(/[\r\n]/g, '').slice(0, 120);
  return path.startsWith('/') ? path : `/${path}`;
}

function isDiscordWebhook(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && ['discord.com', 'discordapp.com'].includes(parsed.hostname);
  } catch (_) {
    return false;
  }
}

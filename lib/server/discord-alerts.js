const WEBHOOK_KEYS = [
  'DISCORD_ERROR_WEBHOOK_URL',
  'DISCORD_WEBHOOK_URL',
  'webhookbooking',
  'DISCORD_WEBHOOK_Booking',
  'webhook',
  'SUPPORT_DISCORD_WEBHOOK_URL'
];

export async function sendDiscordErrorAlert({ provider = 'Website', action = 'Request failed', requestId = '', status = '', error = '' } = {}) {
  const webhookUrl = WEBHOOK_KEYS.map((key) => String(process.env[key] || '').trim()).find(Boolean);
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

/**
 * Telegram alerts (phase 6).
 *
 * Optional operator notifications for the events that need a human: budget
 * caps, key auto-disables, degradation transitions and failed catalog
 * syncs. Configuration is env-only (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID,
 * read fresh on every call so a rotation takes effect without a restart);
 * nothing is hardcoded, committed or logged.
 *
 * Delivery is fire-and-forget: callers use `void sendTelegramAlert(...)`
 * and the function never throws, so a Telegram outage can never break a
 * request, a health pass or a sync. Dedup lives in the settings table:
 * each event carries one key of the form
 * `telegram_alerts_fired:<event>:<id>:<period>`, marked fired before the
 * POST goes out, so each event alerts exactly once per period.
 */
import { getSetting, setSetting } from '../db/index.js';
import { providerLog } from '../lib/server-logs.js';

/** Timeout for the Telegram Bot API call. */
export const TELEGRAM_TIMEOUT_MS = 10_000;

/** Longest message sent to Telegram, in characters. */
export const TELEGRAM_MAX_TEXT_LENGTH = 1000;

const TELEGRAM_API_BASE = 'https://api.telegram.org';

/** A Telegram bot token looks like `123456789:AAE...` (digits, a colon, then word characters or hyphens). */
const TELEGRAM_TOKEN_PATTERN = /^\d+:[\w-]+$/;

export interface TelegramConfig {
  token: string;
  chatId: string;
}

/**
 * Read the Telegram configuration from the environment. Returns null when
 * the bot token or chat id is missing, or when the token is not shaped
 * like a Telegram bot token.
 */
export function telegramConfig(): TelegramConfig | null {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return null;
  if (!TELEGRAM_TOKEN_PATTERN.test(token)) return null;
  return { token, chatId };
}

/** Format a timestamp for the Asia/Dhaka timezone, in en-GB style. */
export function formatDhakaTime(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(now));
}

/**
 * Send one Telegram message, unless it was already sent for this dedup
 * key. The key is marked fired in the settings table before the POST goes
 * out, so a slow or failing Telegram never causes a repeat. Returns true
 * when Telegram accepted the message, false when it was skipped (no
 * config, already fired, delivery failed). Never throws: when the config
 * is missing, when Telegram is unreachable, or when the API answers with
 * an error, the alert is skipped and the caller carries on.
 */
export async function sendTelegramAlert(text: string, dedupKey: string): Promise<boolean> {
  try {
    const config = telegramConfig();
    if (!config) return false;
    if (getSetting(dedupKey)) return false;
    setSetting(dedupKey, new Date().toISOString());
    const res = await fetch(`${TELEGRAM_API_BASE}/bot${config.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: config.chatId, text: text.slice(0, TELEGRAM_MAX_TEXT_LENGTH) }),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Status only: the URL carries the token, so it is never logged.
      providerLog('warn', `[telegram] alert not delivered (HTTP ${res.status})`, {
        event: 'telegram_alert_failed',
      });
      return false;
    }
    return true;
  } catch {
    // Alerting is observational: never throw, never break the caller.
    return false;
  }
}

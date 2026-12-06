import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getSetting, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { logRequest } from '../../lib/request-log.js';
import { clearLogs, ringSnapshot } from '../../lib/server-logs.js';
import { setMonthlyBudgetCaps } from '../../services/key-budget.js';
import { noteBudgetAlerts } from '../../services/budget-alerts.js';
import { resetDegradationState, updateDegradationState } from '../../services/degradation.js';
import {
  TELEGRAM_MAX_TEXT_LENGTH,
  formatDhakaTime,
  sendTelegramAlert,
  telegramConfig,
} from '../../services/telegram-alerts.js';

const TOKEN = '123456789:AAEtest-token';
const CHAT_ID = '987654321';

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 10));

const fetchMock = vi.fn();

let keyId = 0;
let nextDegId = 50000;

function insertKey(): void {
  const { encrypted, iv, authTag } = encrypt('sk-test');
  const result = getDb()
    .prepare(
      `INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status)
       VALUES ('groq', 'alert-test', ?, ?, ?, 1, 'healthy')`,
    )
    .run(encrypted, iv, authTag);
  keyId = Number(result.lastInsertRowid);
}

function seedDegKey(platform: string, status: string): void {
  const id = ++nextDegId;
  const enc = encrypt(`deg-${id}`);
  getDb()
    .prepare(
      `INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, platform, `deg-${id}`, enc.encrypted, enc.iv, enc.authTag, 1, status);
}

function fetchBody(callIndex: number): { chat_id: string; text: string } {
  const init = fetchMock.mock.calls[callIndex][1] as RequestInit;
  return JSON.parse(String(init.body)) as { chat_id: string; text: string };
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM api_keys').run();
  getDb().prepare('DELETE FROM requests').run();
  getDb().prepare('DELETE FROM key_monthly_usage').run();
  getDb().prepare("DELETE FROM settings WHERE key LIKE 'budget_alerts_fired%'").run();
  getDb().prepare("DELETE FROM settings WHERE key LIKE 'telegram_alerts_fired%'").run();
  clearLogs();
  resetDegradationState();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true } as Response);
  vi.stubGlobal('fetch', fetchMock);
  process.env.TELEGRAM_BOT_TOKEN = TOKEN;
  process.env.TELEGRAM_CHAT_ID = CHAT_ID;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
});

describe('telegramConfig', () => {
  it('returns null when the bot token or chat id is missing', () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    expect(telegramConfig()).toBeNull();
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    expect(telegramConfig()).toBeNull();
  });

  it('returns null for a malformed bot token', () => {
    process.env.TELEGRAM_BOT_TOKEN = 'not-a-telegram-token';
    expect(telegramConfig()).toBeNull();
    process.env.TELEGRAM_BOT_TOKEN = 'letters:abc';
    expect(telegramConfig()).toBeNull();
  });

  it('returns the token and chat id for a valid bot token', () => {
    expect(telegramConfig()).toEqual({ token: TOKEN, chatId: CHAT_ID });
  });
});

describe('formatDhakaTime', () => {
  it('formats a timestamp in the Asia/Dhaka timezone', () => {
    // 2026-01-01 00:00 UTC is 06:00 in Dhaka (UTC+6).
    const text = formatDhakaTime(Date.UTC(2026, 0, 1, 0, 0, 0));
    expect(text).toContain('2026');
    expect(text).toContain('06:00');
  });
});

describe('sendTelegramAlert', () => {
  it('posts the message to the Bot API and marks the dedup key fired', async () => {
    const sent = await sendTelegramAlert('hello', 'telegram_alerts_fired:test:1:2026-01');
    expect(sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(fetchBody(0)).toEqual({ chat_id: CHAT_ID, text: 'hello' });
    expect(getSetting('telegram_alerts_fired:test:1:2026-01')).toBeTruthy();
  });

  it('sends each dedup key only once', async () => {
    expect(await sendTelegramAlert('first', 'telegram_alerts_fired:test:2:2026-01')).toBe(true);
    expect(await sendTelegramAlert('second', 'telegram_alerts_fired:test:2:2026-01')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchBody(0).text).toBe('first');
  });

  it('truncates messages longer than 1000 characters', async () => {
    const long = 'x'.repeat(1500);
    expect(await sendTelegramAlert(long, 'telegram_alerts_fired:test:3:2026-01')).toBe(true);
    expect(fetchBody(0).text).toHaveLength(TELEGRAM_MAX_TEXT_LENGTH);
    expect(fetchBody(0).text).toBe('x'.repeat(1000));
  });

  it('never throws and never logs the token when Telegram fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(sendTelegramAlert('hello', 'telegram_alerts_fired:test:4:2026-01')).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 } as Response);
    await expect(sendTelegramAlert('hello', 'telegram_alerts_fired:test:5:2026-01')).resolves.toBe(false);
    const logged = ringSnapshot().map(entry => entry.message).join('
');
    expect(logged).not.toContain(TOKEN);
  });

  it('returns false without calling fetch when Telegram is not configured', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    await expect(sendTelegramAlert('hello', 'telegram_alerts_fired:test:6:2026-01')).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('budget hook', () => {
  it('sends one Telegram message per fresh crossing batch', async () => {
    insertKey();
    setMonthlyBudgetCaps(keyId, { requestCap: 10, tokenCap: 0 });
    for (let i = 0; i < 7; i++) logRequest('groq', 'llama', keyId, 'success', 10, 0, 5, null);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    logRequest('groq', 'llama', keyId, 'success', 10, 0, 5, null);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchBody(0).chat_id).toBe(CHAT_ID);
    expect(fetchBody(0).text).toContain('budget');
    expect(fetchBody(0).text).toContain('80%');
    // A repeat note finds no fresh crossings, so nothing more is sent.
    noteBudgetAlerts(keyId);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('degradation hook', () => {
  it('alerts once on entry, nothing while already degraded, and once on exit', async () => {
    seedDegKey('groq', 'ok');
    seedDegKey('google', 'error');
    seedDegKey('openrouter', 'error');
    updateDegradationState(0);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    updateDegradationState(60_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchBody(0).text).toContain('Entering degraded mode');
    // Already degraded: no further alert.
    updateDegradationState(61_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Recover and wait out the exit grace period.
    getDb().prepare("UPDATE api_keys SET status = 'ok' WHERE status = 'error'").run();
    updateDegradationState(61_001);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    updateDegradationState(181_001);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchBody(1).text).toContain('Exiting degraded mode');
  });
});

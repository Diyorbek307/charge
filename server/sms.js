import { playMoney } from './money.js';
import crypto from 'node:crypto';
import { db } from './db.js';
import { mailConfigured, sendCodeLetter } from './mail.js';

/**
 * One-time codes for driver sign-in, sign-up and password recovery, by SMS
 * to a phone or by letter to an email address.
 *
 * Codes are stored hashed, expire, allow a handful of guesses and are rate
 * limited per phone and per client. Delivery goes through Eskiz.uz — the
 * common SMS gateway in Uzbekistan — once its credentials are configured, or
 * else through Telegram Gateway (gateway.telegram.org): the code comes to the
 * phone number's Telegram, from Telegram's own "Verification Codes" chat. It
 * needs only a Telegram account and a balance, no company papers or SMS
 * contract, and costs about a cent a code.
 * Until then the demo returns the code in the response so the flow stays
 * explorable; outside the demo an unconfigured gateway refuses to pretend.
 */

// Codes shown on screen are the demo's: never once real money is taken (server/money.js).
const DEMO_MODE = playMoney();

const ESKIZ = {
  email: process.env.ESKIZ_EMAIL || '',
  password: process.env.ESKIZ_PASSWORD || '',
  from: process.env.ESKIZ_FROM || '4546',
  base: 'https://notify.eskiz.uz/api',
};
const eskizConfigured = () => Boolean(ESKIZ.email && ESKIZ.password);

const TG_GATEWAY = {
  token: process.env.TELEGRAM_GATEWAY_TOKEN || '',
  base: (process.env.TELEGRAM_GATEWAY_URL || 'https://gatewayapi.telegram.org').replace(/\/$/, ''),
};
const tgConfigured = () => Boolean(TG_GATEWAY.token);

export const smsConfigured = () => eskizConfigured() || tgConfigured();
/** Where a code to a phone goes: 'sms' (Eskiz) or 'telegram' (Telegram Gateway). */
export const phoneCodeVia = () => (eskizConfigured() || !tgConfigured() ? 'sms' : 'telegram');

const CODE_TTL_MS = 5 * 60_000;
const RESEND_AFTER_MS = 60_000;
const MAX_PER_PHONE_PER_HOUR = 5;
const MAX_PER_CLIENT_PER_HOUR = 20;
const MAX_ATTEMPTS = 5;
export const PURPOSES = ['register', 'reset', 'signin'];

/**
 * The countries a sign-in number may come from, as the app offers them
 * (src/lib/phoneCountries.ts): code → digits after it. Only these, so codes
 * cannot be sent to expensive numbers anywhere in the world.
 */
export const PHONE_CODES = { 998: [9, 9], 7: [10, 10], 996: [9, 9], 992: [9, 9], 993: [8, 8], 994: [9, 9], 90: [10, 10], 971: [9, 9], 82: [9, 10], 86: [11, 11], 1: [10, 10], 44: [10, 10], 49: [10, 11] };

/**
 * "+998 90 123-45-67", "901234567" and "998901234567" all become "+998901234567".
 * Another country's number comes with its "+": "+7 701 123 45 67" → "+77011234567".
 */
export function normalizePhone(raw) {
  const text = String(raw ?? '').trim();
  let digits = text.replace(/\D/g, '');
  if (digits.length === 9) digits = `998${digits}`;
  if (/^998\d{9}$/.test(digits)) return `+${digits}`;
  if (!text.startsWith('+') || digits.startsWith('998')) return null;
  const code = Object.keys(PHONE_CODES).sort((a, b) => b.length - a.length).find(c => digits.startsWith(c));
  if (!code) return null;
  const [min, max] = PHONE_CODES[code];
  const rest = digits.length - code.length;
  return rest >= min && rest <= max ? `+${digits}` : null;
}

/** "Name@Mail.ru " becomes "name@mail.ru"; anything that is not an address, null. */
export function normalizeEmail(raw) {
  const email = String(raw ?? '').trim().toLowerCase();
  return email.length <= 120 && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email) ? email : null;
}

const codes = () => (db.data.smsCodes ??= []);
const hashCode = (phone, purpose, code) =>
  crypto.createHash('sha256').update(`${phone}:${purpose}:${code}`).digest('hex');

// Per-client limits live in memory: they only need to survive the burst.
const clientHits = new Map();
function clientAllowed(client) {
  const now = Date.now();
  const hits = (clientHits.get(client) ?? []).filter(t => now - t < 3_600_000);
  if (hits.length >= MAX_PER_CLIENT_PER_HOUR) return false;
  hits.push(now);
  clientHits.set(client, hits);
  return true;
}

let eskizToken = null;
async function eskizLogin() {
  const form = new FormData();
  form.set('email', ESKIZ.email);
  form.set('password', ESKIZ.password);
  const res = await fetch(`${ESKIZ.base}/auth/login`, { method: 'POST', body: form, signal: AbortSignal.timeout(10_000) });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.data?.token) throw new Error(`Eskiz login failed (${res.status} ${String(data?.message ?? '').slice(0, 120)})`);
  eskizToken = data.data.token;
}

async function eskizSend(phone, text, retried = false) {
  if (!eskizToken) await eskizLogin();
  const form = new FormData();
  form.set('mobile_phone', phone.slice(1));
  form.set('message', text);
  form.set('from', ESKIZ.from);
  const res = await fetch(`${ESKIZ.base}/message/sms/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${eskizToken}` },
    body: form,
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401 && !retried) {
    eskizToken = null;
    return eskizSend(phone, text, true);
  }
  if (!res.ok) throw new Error(`Eskiz send failed (${res.status} ${(await res.text().catch(() => '')).slice(0, 200)})`);
}

/** Sends our own code to the phone's Telegram; it expires there with ours, and an unread one is refunded. */
async function tgSend(phone, code) {
  const res = await fetch(`${TG_GATEWAY.base}/sendVerificationMessage`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TG_GATEWAY.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone_number: phone, code, ttl: CODE_TTL_MS / 1000 }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) throw new Error(`Telegram Gateway send failed (${res.status} ${data?.error ?? ''})`);
}

/**
 * Issues a code. Resolves to { ok, via, demoCode? } or { status, error }.
 * The caller decides whether the phone may receive one for this purpose.
 */
export async function issueCode(phone, purpose, client) {
  const now = Date.now();
  db.data.smsCodes = codes().filter(c => c.expires > now - 3_600_000);

  const recent = codes().filter(c => c.phone === phone && now - c.created < 3_600_000);
  // The resend pause is per purpose: signing up and then resetting is legitimate.
  const last = recent.filter(c => c.purpose === purpose).reduce((m, c) => Math.max(m, c.created), 0);
  if (now - last < RESEND_AFTER_MS) {
    return { status: 429, error: 'Код уже отправлен — повторить можно через минуту', retryAfter: Math.ceil((RESEND_AFTER_MS - (now - last)) / 1000) };
  }
  if (recent.length >= MAX_PER_PHONE_PER_HOUR) return { status: 429, error: 'Слишком много кодов на этот номер — попробуйте через час' };
  if (!clientAllowed(client)) return { status: 429, error: 'Слишком много запросов — попробуйте позже' };
  const byMail = phone.includes('@');
  const configured = byMail ? mailConfigured() : smsConfigured();
  if (!configured && !DEMO_MODE) return { status: 503, error: byMail ? 'Отправка писем не настроена' : 'SMS-сервис не настроен' };

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  // A new code replaces any earlier one for the same purpose.
  db.data.smsCodes = codes().filter(c => !(c.phone === phone && c.purpose === purpose && !c.used));
  const entry = { phone, purpose, hash: hashCode(phone, purpose, code), created: now, expires: now + CODE_TTL_MS, attempts: 0, used: false };
  codes().push(entry);
  db.save();

  if (configured) {
    try {
      if (byMail) await sendCodeLetter(phone, code);
      // Exactly the template sent to Eskiz's moderation (it wants the purpose and the
      // resource named); with Cyrillic in it one SMS holds 70 characters, and this is 65.
      else if (eskizConfigured()) await eskizSend(phone, `Код для входа в приложение Voli: ${code}. Никому не сообщайте его.`);
      else await tgSend(phone, code);
    } catch (err) {
      console.warn(byMail ? '[mail]' : '[sms]', err.message);
      // Nothing reached the person, so the code is dropped: trying again must not meet "already sent".
      db.data.smsCodes = codes().filter(c => c !== entry);
      db.save();
      return { status: 502, error: byMail ? 'Не удалось отправить письмо — попробуйте позже' : 'Не удалось отправить SMS — попробуйте позже' };
    }
    return { ok: true, via: byMail ? 'email' : phoneCodeVia() };
  }
  return { ok: true, demoCode: code };
}

/** Checks and consumes a code. Resolves to true only once per issued code. */
export function consumeCode(phone, purpose, code) {
  const now = Date.now();
  const entry = codes().find(c => c.phone === phone && c.purpose === purpose && !c.used && c.expires > now);
  if (!entry) return { error: 'Код истёк — запросите новый' };
  entry.attempts++;
  const given = Buffer.from(hashCode(phone, purpose, String(code ?? '').trim()), 'hex');
  const expected = Buffer.from(entry.hash, 'hex');
  if (!crypto.timingSafeEqual(given, expected)) {
    if (entry.attempts >= MAX_ATTEMPTS) entry.used = true;
    db.save();
    return { error: entry.used ? 'Слишком много попыток — запросите новый код' : 'Неверный код' };
  }
  entry.used = true;
  db.save();
  return { ok: true };
}

import express from 'express';
import webpush from 'web-push';
import { db } from './db.js';
import { tokenOf } from './session.js';
import { setPushHook } from './api.js';
import { notifyTelegram } from './telegram.js';
import { sendFcm, sendFcmData, fcmConfigured } from './fcm.js';
import { translate, pushLang } from './phrases.js';
import { sendLiveActivity, apnsConfigured } from './apns.js';

/**
 * Web Push notifications, so a driver hears "your turn" with the app closed.
 *
 * Every platform event already carries a visibility scope; push reuses it, so
 * a notification can only ever reach someone who is allowed to see the event.
 */

const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:support@voli.uz';
const MAX_SUBS_PER_ACCOUNT = 5;

// The subscription endpoint is a URL the client supplies and the server then
// POSTs to. Without an allowlist that is a request-forgery primitive, so only
// the push services browsers actually use are accepted.
const ALLOWED_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
const ALLOWED_SUFFIXES = ['.notify.windows.com', '.push.apple.com'];
// Test hooks only: extra host:port pairs, optionally over plain http.
const EXTRA_HOSTS = (process.env.PUSH_ALLOW_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
const ALLOW_HTTP = process.env.PUSH_ALLOW_HTTP === 'true';

export function endpointAllowed(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return false;
  }
  if (EXTRA_HOSTS.includes(url.host)) return url.protocol === 'https:' || (ALLOW_HTTP && url.protocol === 'http:');
  if (url.protocol !== 'https:' || (url.port && url.port !== '443')) return false;
  return ALLOWED_HOSTS.includes(url.hostname) || ALLOWED_SUFFIXES.some(s => url.hostname.endsWith(s));
}

function vapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  // Demo: generate once and keep it with the data, so subscriptions made
  // against this key stay valid across restarts on durable storage.
  if (!db.data.vapid) {
    db.data.vapid = webpush.generateVAPIDKeys();
    db.save();
  }
  return db.data.vapid;
}

const subs = () => (db.data.pushSubs ??= []);
/** The store app's devices: Firebase tokens, one per install (server/fcm.js). */
const devices = () => (db.data.nativePush ??= []);
const FCM_TOKEN = /^[A-Za-z0-9:_-]{20,4096}$/;

/** The language the account's app is in, for its notifications. */
const langOf = accountId => db.byId('accounts', accountId)?.lang ?? 'ru';
function inLang(notice, lang) {
  if (lang === 'ru') return notice;
  const out = { ...notice, title: translate(notice.title, lang), body: translate(notice.body, lang) };
  if (notice.actions) out.actions = notice.actions.map(a => ({ ...a, title: translate(a.title, lang) }));
  return out;
}
/** The app tells its language when it registers and when the driver changes it. */
function rememberLang(account, value) {
  const lang = pushLang(value);
  if (!lang || account.lang === lang) return;
  account.lang = lang;
  db.save();
}

/** The same notice to the store app on each of these accounts' phones. */
async function sendNative(accountIds, { title, body, url, tag }) {
  if (!fcmConfigured()) return 0;
  const targets = devices().filter(d => accountIds.has(d.accountId));
  let sent = 0;
  const gone = new Set();
  await Promise.all(targets.map(async d => {
    const r = await sendFcm(d.token, inLang({ title, body, url, tag }, langOf(d.accountId)));
    if (r === 'sent') sent++;
    else if (r === 'gone') gone.add(d.token);
  }));
  if (gone.size) {
    db.data.nativePush = devices().filter(d => !gone.has(d.token));
    db.save();
  }
  return sent;
}

const num = (n, digits = 1) => (Math.round(n * 10 ** digits) / 10 ** digits).toLocaleString('ru-RU', { maximumFractionDigits: digits }).replace(/ /g, ' ');

/** The charge's live card on Android phones; other phones get the ordinary notice at the start and the end. */
async function sendLiveCard(session, { title, body, first, final, live }) {
  if (!fcmConfigured() && !apnsConfigured()) return;
  const station = db.byId('stations', session.stationId);
  const idx = station?.connectors.findIndex(c => c.id === session.connectorId) ?? -1;
  const point = idx >= 0 ? String.fromCharCode(65 + idx) : '';
  const left = live.left ? `ещё ~${live.left} мин` : '';
  const status = live.stage === 'done' ? '✅ Зарядка завершена' : live.stage === 'stopped' ? 'Зарядка остановлена' : 'Идёт зарядка';
  const gone = new Set();
  // The same numbers and labels for Android's card and the iPhone's Live Activity.
  const stateFor = lang => {
    const t = text => translate(text, lang);
    return {
      stage: live.stage,
      pct: live.pct === null || live.pct === undefined ? -1 : Number(live.pct),
      energy: num(live.energy ?? 0),
      cost: num(live.cost ?? 0, 0),
      power: live.power === null || live.power === undefined ? '' : num(live.power),
      status: t(status),
      left: left ? t(left) : '',
      lEnergy: t('Энергия'), lCost: t('Стоимость'), lPower: t('Мощность'),
      uKwh: t('кВт·ч'), uSum: t('сум'), uKw: t('кВт'),
    };
  };
  // iPhones that started a Live Activity for this charge (src/lib/liveActivity.ts).
  if (apnsConfigured()) {
    const lang = langOf(session.userId);
    const acts = liveActivities().filter(a => a.sessionId === session.id);
    for (const a of acts) {
      const r = await sendLiveActivity(a.token, { state: stateFor(lang), end: final, alert: final ? { title: translate(title, lang), body: translate(body, lang) } : null });
      if (r === 'gone' || final) a.done = true;
    }
    if (acts.some(a => a.done)) {
      db.data.liveActivities = liveActivities().filter(a => !a.done);
      db.save();
    }
  }
  if (!fcmConfigured()) return;
  for (const d of devices().filter(x => x.accountId === session.userId)) {
    const lang = langOf(d.accountId);
    const t = text => translate(text, lang);
    const tag = `charge-${session.id}`;
    const url = final ? '/?portal=driver' : '/?portal=driver&go=charging';
    if (d.platform !== 'android') {
      // An iPhone with a Live Activity for this charge hears it there, not as a notice.
      if (!first && !final) continue;
      if (liveActivities().some(a => a.sessionId === session.id && a.userId === session.userId) && !final) continue;
      const r = await sendFcm(d.token, inLang({ title, body, url, tag }, lang));
      if (r === 'gone') gone.add(d.token);
      continue;
    }
    const r = await sendFcmData(d.token, {
      kind: 'charge',
      stage: live.stage,
      tag,
      url,
      station: session.stationName ?? '',
      sub: [session.connector, point && `${t('Точка')} ${point}`].filter(Boolean).join(' · '),
      pct: live.pct === null || live.pct === undefined ? '' : String(live.pct),
      energy: num(live.energy ?? 0),
      cost: num(live.cost ?? 0, 0),
      power: live.power === null || live.power === undefined ? '' : num(live.power),
      status: t(status),
      left: left ? t(left) : '',
      lEnergy: t('Энергия'),
      lCost: t('Стоимость'),
      lPower: t('Мощность'),
      uKwh: t('кВт·ч'),
      uKw: t('кВт'),
      uSum: t('сум'),
      title: t(title),
      body: t(body),
    });
    if (r === 'gone') gone.add(d.token);
  }
  if (gone.size) {
    db.data.nativePush = devices().filter(d => !gone.has(d.token));
    db.save();
  }
}

function removeSub(endpoint) {
  const before = subs().length;
  db.data.pushSubs = subs().filter(s => s.endpoint !== endpoint);
  if (subs().length !== before) db.save();
}

/** Which events notify, and when. */
const KINDS = {
  'queue.ready': { title: 'Ваша очередь подошла', url: '/?portal=driver' },
  'autocharge.linked': { title: 'Autocharge включён', url: '/?portal=driver' },
  'autocharge.start': { title: 'Зарядка началась сама', url: '/?portal=driver&go=charging' },
  'credit.due': { title: 'Завтра срок оплаты долга', url: '/?portal=driver' },
  'network.low': { title: 'Мало денег на балансе сети', url: '/?portal=driver' },
  'booking.expire': { title: 'Бронь истекла', url: '/?portal=driver' },
  // Only when someone else ended it — a driver who pressed stop already knows.
  // A charge stopped at its goal is announced by session.goal, with the reminder to free the spot.
  'session.stop': { title: 'Зарядка завершена', url: '/?portal=driver', when: e => !['driver', 'business'].includes(e.portal) && db.byId('sessions', e.entity)?.stopReason !== 'goal' },
  'session.goal': { title: 'Зарядка завершена — освободите место', url: '/?portal=driver' },
  'session.funds': { title: 'Деньги на кошельке закончились', url: '/?portal=driver' },
  'session.idle.warn': { title: 'Освободите разъём', url: '/?portal=driver' },
  'session.idle': { title: 'Плата за простой', url: '/?portal=driver&go=history' },
  'photo.decision': { title: 'Ваше фото станции', url: '/?portal=driver' },
  'session.progress': { title: 'Зарядка почти готова', url: '/?portal=driver' },
  'session.failed': { title: 'Зарядка не началась', url: '/?portal=driver' },
  // The driver hears back from support; support sees new messages in the admin portal.
  'support.message': { title: 'Ответ поддержки', url: '/?portal=driver', when: e => ['support', 'ai'].includes(e.payload?.from) },
  'promo.campaign': { title: 'Новая акция Voli', url: '/?portal=driver&go=deals' },
  'schedule.started': { title: 'Отложенная зарядка началась', url: '/?portal=driver' },
  'schedule.failed': { title: 'Отложенная зарядка не началась', url: '/?portal=driver' },
  'alert.new': { title: 'Новое оповещение', url: '/?portal=operator' },
  // Only provider-confirmed top-ups, not the demo's direct button.
  'wallet.topup': { title: 'Кошелёк пополнен', url: '/?portal=driver', when: e => e.portal === 'system' },
  'fleet.limit': { title: 'Лимит сотрудника', url: '/?portal=business' },
  'fleet.balance': { title: 'Низкий баланс счёта', url: '/?portal=business' },
  'sos.new': { title: 'SOS от водителя', url: '/?portal=admin' },
  'sos.update': { title: 'SOS', url: '/?portal=driver' },
  'family.invite': { title: 'Семейный кошелёк', url: '/?portal=driver' },
  'host.decision': { title: 'Частная зарядка', url: '/?portal=driver' },
  'host.applied': { title: 'Заявка на частную зарядку', url: '/?portal=admin' },
  'community.broken': { title: 'Водитель: станция не работает', url: '/?portal=operator' },
};

function recipients(event) {
  const scope = event.scope ?? {};
  const ids = new Set();
  if (scope.userId) ids.add(scope.userId);
  // From the indexes by company and portal: one event must not read every driver.
  const staffOf = (portal, orgId) => db.rowsOf('accounts', 'orgId', orgId).filter(a => a.portal === portal);
  if (event.type === 'alert.new' && scope.operatorId) {
    for (const a of staffOf('operator', scope.operatorId)) ids.add(a.id);
  }
  // The dispatcher on duty is every admin.
  if (event.type === 'sos.new' || event.type === 'host.applied') {
    for (const a of db.rowsOf('accounts', 'portal', 'admin')) ids.add(a.id);
  }
  // Offers go only to drivers who agreed to hear about them.
  if (event.type === 'promo.campaign') {
    for (const a of db.rowsOf('accounts', 'portal', 'driver')) if (a.consent?.marketing) ids.add(a.id);
  }
  if (event.type === 'community.broken' && scope.operatorId) {
    for (const a of staffOf('operator', scope.operatorId)) ids.add(a.id);
  }
  if ((event.type === 'wallet.topup' || event.type.startsWith('fleet.')) && scope.fleet) {
    // The managers of that company only (true: from before companies had ids, the demo one).
    for (const a of staffOf('business', scope.fleet === true ? 'biz-001' : scope.fleet)) ids.add(a.id);
  }
  return ids;
}

/**
 * web-push does the RFC 8291 encryption and VAPID signing; the request itself
 * is sent here. That keeps the transport ours: redirects are refused, so an
 * allowlisted host cannot bounce the request somewhere it was never allowed.
 */
async function sendTo(targets, payload) {
  const keys = vapidKeys();
  let sent = 0;
  await Promise.all(
    targets.map(async sub => {
      if (!endpointAllowed(sub.endpoint)) return removeSub(sub.endpoint);
      try {
        const details = webpush.generateRequestDetails({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(inLang(payload, langOf(sub.accountId))), {
          TTL: 3600,
          vapidDetails: { subject: SUBJECT, publicKey: keys.publicKey, privateKey: keys.privateKey },
        });
        const res = await fetch(details.endpoint, {
          method: details.method,
          headers: details.headers,
          body: details.body,
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        // 404/410 mean the browser dropped the subscription for good.
        if (res.status === 404 || res.status === 410) return removeSub(sub.endpoint);
        if (!res.ok) return console.warn('[push] delivery failed:', res.status);
        sub.lastSentAt = new Date().toISOString();
        sent++;
      } catch (err) {
        console.warn('[push] delivery failed:', err.message);
      }
    }),
  );
  db.save();
  return sent;
}

async function deliver(event) {
  const kind = KINDS[event.type];
  if (!kind || (kind.when && !kind.when(event))) return;
  const ids = recipients(event);
  if (ids.size === 0) return;
  // Accounts linked to Telegram get the same notice from the bot.
  void notifyTelegram(ids, kind.title, event.message);
  // The end of a charge replaces its live notification on the lock screen.
  const charge = ['session.stop', 'session.goal', 'session.progress'].includes(event.type) && event.entity ? `charge-${event.entity}` : null;
  void sendNative(ids, { title: kind.title, body: event.message, tag: charge ?? event.type, url: charge ? '/?portal=driver&go=charging' : kind.url });
  const targets = subs().filter(s => ids.has(s.accountId));
  if (targets.length === 0) return;
  await sendTo(targets, { title: kind.title, body: event.message, tag: charge ?? event.type, url: charge ? '/?portal=driver&go=charging' : kind.url, ...(charge ? { renotify: true } : {}) });
}

/**
 * The charge on the lock screen: one notification per charge, updated in
 * place (same tag, silent) with the percentage, time left, energy and cost.
 * Sent straight to the driver's devices, not through events or Telegram.
 */
export async function pushLiveCharge(session, { title, body, first, final = false, live = null }) {
  // The store app on Android draws its own live card (ChargeNotice.java) from the numbers, updated in place.
  if (live) void sendLiveCard(session, { title, body, first, final, live });
  else if (first || final) void sendNative(new Set([session.userId]), { title, body, tag: `charge-${session.id}`, url: final ? '/?portal=driver' : '/?portal=driver&go=charging' });
  const targets = subs().filter(s => s.accountId === session.userId);
  if (!targets.length) return 0;
  // The closing notice no longer sticks: the driver can swipe it away.
  return sendTo(targets, { title, body, tag: `charge-${session.id}`, url: final ? '/?portal=driver' : '/?portal=driver&go=charging', silent: !first, renotify: false, sticky: !final, actions: final ? [] : [{ action: 'open', title: 'Открыть зарядку' }] });
}

function viewerOf(req) {
  return db.resolveToken(tokenOf(req))?.account ?? null;
}

function requireViewer(req, res, next) {
  req.account = viewerOf(req);
  if (!req.account) return res.status(401).json({ error: 'Не авторизован' });
  next();
}

export const pushApi = express.Router();
pushApi.use(express.json());

pushApi.get('/vapid-key', (_req, res) => res.json({ publicKey: vapidKeys().publicKey }));

pushApi.get('/status', requireViewer, (req, res) => {
  res.json({ subscriptions: subs().filter(s => s.accountId === req.account.id).length, devices: devices().filter(d => d.accountId === req.account.id).length });
});

/** The store app registers its Firebase token after the driver allows notifications. */
pushApi.post('/native', requireViewer, (req, res) => {
  const token = String(req.body?.token ?? '');
  const platform = req.body?.platform === 'ios' ? 'ios' : 'android';
  if (!FCM_TOKEN.test(token)) return res.status(400).json({ error: 'Некорректный токен устройства' });
  rememberLang(req.account, req.body?.lang);
  db.data.nativePush = devices().filter(d => d.token !== token);
  devices().push({ token, platform, accountId: req.account.id, portal: req.account.portal, created: new Date().toISOString() });
  const mine = devices().filter(d => d.accountId === req.account.id);
  if (mine.length > MAX_SUBS_PER_ACCOUNT) {
    const drop = new Set(mine.slice(0, mine.length - MAX_SUBS_PER_ACCOUNT).map(d => d.token));
    db.data.nativePush = devices().filter(d => !drop.has(d.token));
  }
  db.save();
  res.json({ registered: true, delivery: fcmConfigured() });
});

/** Signing out of the store app stops its notifications. */
/** The push token Apple issued for a charge's Live Activity on an iPhone. */
const liveActivities = () => (db.data.liveActivities ??= []);
pushApi.post('/live-activity', requireViewer, (req, res) => {
  const sessionId = String(req.body?.sessionId ?? '');
  const token = String(req.body?.token ?? '');
  if (!/^[a-f0-9]{32,512}$/i.test(token)) return res.status(400).json({ error: 'Некорректный токен' });
  const session = db.byId('sessions', sessionId);
  if (!session || session.userId !== req.account.id) return res.status(404).json({ error: 'Зарядка не найдена' });
  db.data.liveActivities = liveActivities().filter(a => a.sessionId !== sessionId && Date.now() - Date.parse(a.at) < 24 * 3600_000);
  liveActivities().push({ sessionId, userId: req.account.id, token, at: new Date().toISOString() });
  db.save();
  res.json({ registered: true, delivery: apnsConfigured() });
});

pushApi.post('/native/remove', requireViewer, (req, res) => {
  const token = String(req.body?.token ?? '');
  db.data.nativePush = devices().filter(d => !(d.token === token && d.accountId === req.account.id));
  db.save();
  res.json({ registered: false });
});

pushApi.post('/subscribe', requireViewer, (req, res) => {
  const { endpoint, keys } = req.body ?? {};
  if (!endpointAllowed(endpoint)) return res.status(400).json({ error: 'Неподдерживаемый push-сервис' });
  if (typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string') {
    return res.status(400).json({ error: 'Некорректная подписка' });
  }
  rememberLang(req.account, req.body?.lang);
  removeSub(endpoint);
  subs().push({
    endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
    accountId: req.account.id,
    portal: req.account.portal,
    created: new Date().toISOString(),
    lastSentAt: null,
  });
  // Keep only the newest few devices per account.
  const mine = subs().filter(s => s.accountId === req.account.id);
  for (const old of mine.slice(0, Math.max(0, mine.length - MAX_SUBS_PER_ACCOUNT))) removeSub(old.endpoint);
  db.save();
  res.json({ subscribed: true });
});

pushApi.post('/lang', requireViewer, (req, res) => {
  if (!pushLang(req.body?.lang)) return res.status(400).json({ error: 'Неизвестный язык' });
  rememberLang(req.account, req.body.lang);
  res.json({ lang: req.account.lang });
});

pushApi.post('/unsubscribe', requireViewer, (req, res) => {
  const endpoint = req.body?.endpoint;
  const own = subs().find(s => s.endpoint === endpoint && s.accountId === req.account.id);
  if (own) removeSub(endpoint);
  res.json({ subscribed: false });
});

pushApi.post('/test', requireViewer, async (req, res) => {
  const targets = subs().filter(s => s.accountId === req.account.id);
  const phones = devices().filter(d => d.accountId === req.account.id).length;
  if (targets.length === 0 && phones === 0) return res.status(404).json({ error: 'Уведомления не включены на этом устройстве' });
  const notice = { title: 'Voli', body: 'Уведомления работают — сообщим, когда подойдёт очередь или закончится зарядка.', tag: 'test', url: '/' };
  const sent = (targets.length ? await sendTo(targets, notice) : 0) + (await sendNative(new Set([req.account.id]), notice));
  res.json({ sent });
});

/** Hooks delivery into every platform event. Call once at startup. */
export function attachPush() {
  setPushHook(event => {
    deliver(event).catch(err => console.warn('[push]', err.message));
  });
}

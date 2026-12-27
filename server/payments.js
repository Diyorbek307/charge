import crypto from 'node:crypto';
import { setting } from './settings.js';
import express from 'express';
import { db } from './db.js';
import { tokenOf } from './session.js';
import { alertTeam } from './alerts.js';
import { playMoney } from './money.js';

/** A callback from a payment system that does not prove itself: someone may be faking payments. */
const badSignature = (provider, operatorId) =>
  void alertTeam(`pay-sign:${provider}:${operatorId ?? 'voli'}`, 'Платёж: запрос с неверной подписью', [['Система', provider], ['Касса', operatorId ?? 'Voli']]);
import { emit } from './api.js';
import { isDirect, creditNetwork, reverseTopUp, netBalance } from './direct.js';
import { keptOrders } from './orderKeep.js';

/**
 * Wallet top-ups through Payme and Click, Uzbekistan's two main payment rails.
 *
 * Both implementations follow the providers' merchant protocols as published:
 *   - Payme Merchant API: JSON-RPC 2.0, HTTP Basic "Paycom:<key>", amounts in
 *     tiyin, transaction states 1 / 2 / -1 / -2, 12-hour creation timeout.
 *   - Click SHOP API: Prepare (action 0) then Complete (action 1), each signed
 *     with an MD5 of the request fields and the merchant secret.
 *
 * A partner network paid directly has its own Payme cashbox / Click service:
 * its callbacks come to /payme/<operatorId> and /click/<operatorId>/…, are
 * checked with that network's key, and credit the driver's balance at that
 * network — the money itself goes to the network (server/direct.js).
 *
 * A wallet is credited only when the provider confirms the payment in a signed
 * callback. With no merchant keys configured, demo sandbox credentials are
 * used and a sandbox endpoint drives the very same callback logic, so the
 * integration is exercised end to end before a merchant account exists.
 */

// Sandbox keys only while no real money is taken anywhere (server/money.js).
const DEMO_MODE = playMoney();
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://app.voli.uz').replace(/\/$/, '');

const PAYME = {
  merchantId: process.env.PAYME_MERCHANT_ID || (DEMO_MODE ? 'demo-merchant' : ''),
  key: process.env.PAYME_KEY || (DEMO_MODE ? 'demo-payme-key' : ''),
  checkout: process.env.PAYME_TEST === 'false' ? 'https://checkout.paycom.uz' : 'https://checkout.test.paycom.uz',
  live: Boolean(process.env.PAYME_KEY),
};

/**
 * Payme Subscribe API (receipts): our server creates a receipt, the driver pays
 * it at checkout.paycom.uz/<receipt id> (button or QR), and we ask Payme for its
 * state until it is 4 — paid. No callback from Payme is needed. It is on when
 * the cashbox ID and its key-password are set; PAYME_TEST=false switches from
 * Payme's test server to the real one.
 */
const PAYME_RECEIPTS = {
  id: process.env.PAYME_CASHBOX_ID || '',
  key: process.env.PAYME_CASHBOX_KEY || '',
  api: process.env.PAYME_API_URL || (process.env.PAYME_TEST === 'false' ? 'https://checkout.paycom.uz/api' : 'https://checkout.test.paycom.uz/api'),
  checkout: process.env.PAYME_TEST === 'false' ? 'https://checkout.paycom.uz' : 'https://checkout.test.paycom.uz',
};
const receiptsOn = () => Boolean(PAYME_RECEIPTS.id && PAYME_RECEIPTS.key);

/**
 * What the tax receipt says about a top-up, sent with each Payme receipt. The
 * code of the service (IKPU) and its package code come from tasnif.soliq.uz and
 * are the accountant's call, so nothing is sent until all three are set.
 */
const FISCAL = {
  code: process.env.PAYME_IKPU || '',
  packageCode: process.env.PAYME_PACKAGE_CODE || '',
  vat: process.env.PAYME_VAT_PERCENT ?? '',
};
const fiscalDetail = amount => (FISCAL.code && FISCAL.packageCode && FISCAL.vat !== '' && Number.isFinite(Number(FISCAL.vat))
  ? { detail: { receipt_type: 0, items: [{ title: 'Voli: зарядка электромобиля', price: amount * 100, count: 1, code: FISCAL.code, package_code: FISCAL.packageCode, vat_percent: Number(FISCAL.vat) }] } }
  : {});

class PaymeApiError extends Error {}
let paymeRequestId = 0;
async function paymeApi(method, params) {
  const res = await fetch(PAYME_RECEIPTS.api, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth': `${PAYME_RECEIPTS.id}:${PAYME_RECEIPTS.key}` },
    body: JSON.stringify({ id: ++paymeRequestId, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => null);
  if (!body) throw new PaymeApiError(`Payme ${method}: HTTP ${res.status}`);
  if (body.error) {
    const err = new PaymeApiError(body.error.message?.ru ?? body.error.message ?? `Payme ${method}: ${body.error.code}`);
    err.code = body.error.code;
    throw err;
  }
  return body.result;
}

// Receipt states (Payme): 4 paid, 50 cancelled, 21 queued for cancellation.
const RECEIPT_PAID = 4;
const RECEIPT_CANCELLED = 50;
const checking = new Set();

// An order closed on our side whose receipt may still have been paid: checked for this long.
const LATE_PAYMENT_MS = 7 * 24 * 60 * 60_000;
// The cashbox in use: the real one (PAYME_TEST=false) or Payme's test one.
const RECEIPTS_LIVE = process.env.PAYME_TEST === 'false';
// A receipt from the other cashbox (test receipts after switching to the real one) is not ours to ask about.
// Older receipts carry no mark: they are still asked, and one Payme does not know is closed quietly.
const sameCashbox = o => o.receipt?.live === undefined || o.receipt.live === RECEIPTS_LIVE;
const recheckable = o => o.receipt?.id && sameCashbox(o) && (o.status === 'pending' || (o.status === 'expired' && Date.now() - new Date(o.created).getTime() < LATE_PAYMENT_MS));
// Payme does not know the receipt at all: nothing was paid by it.
const RECEIPT_UNKNOWN = err => err?.code === -31602 || /не найден|not found|topilmadi/i.test(String(err?.message));

/** Payme's own words about a receipt that failed: a text, { message } or { message: { ru } }. Nothing else of the receipt is kept (it carries the card and the phone). */
function receiptError(receipt) {
  const e = receipt?.error;
  if (!e) return null;
  const m = e.message ?? e;
  const text = typeof m === 'string' ? m : m?.ru ?? m?.uz ?? m?.en ?? null;
  return [text, e.code].filter(Boolean).join(' · ').slice(0, 200) || null;
}

/**
 * Why a top-up did not go through. A receipt that ended unpaid is asked about
 * once more, and the team is told in Payme's own words: otherwise a cashbox
 * that takes no money looks like drivers changing their minds.
 */
const REASON_WITHIN_MS = 14 * 24 * 60 * 60_000;
const REASON_TRIES = 3;
async function explainRefusals() {
  const open = [...db.rowsOf('payments', 'status', 'cancelled'), ...db.rowsOf('payments', 'status', 'expired')]
    .filter(o => o.receipt?.id && !o.receipt.unknown && sameCashbox(o) && (o.receipt.asked ?? 0) < REASON_TRIES && Date.now() - new Date(o.created).getTime() < REASON_WITHIN_MS)
    .sort((a, b) => b.created.localeCompare(a.created))
    .slice(0, 10);
  const told = [];
  for (const o of open) {
    o.receipt.asked = (o.receipt.asked ?? 0) + 1;
    try {
      const r = await paymeApi('receipts.get', { id: o.receipt.id });
      o.receipt.asked = REASON_TRIES;
      o.receipt.error = receiptError(r?.receipt ?? r);
    } catch (err) {
      console.warn('[payme receipts] reason not known:', err.message);
      if (o.receipt.asked < REASON_TRIES) continue;
    }
    // Closed by us after a day with nobody paying is no failure, unless Payme names one.
    if (o.status === 'expired' && !o.receipt.error && !o.receipt.refusedByUs) continue;
    told.push([`${o.id}, ${o.amount} сум`, [
      o.receipt.error ?? 'Payme причину не указал — спросите их поддержку по этому номеру',
      ...(o.receipt.refusedByUs ? [`ответ нашего сервера — ${o.receipt.refusedByUs}`] : []),
      ...('billing' in o.receipt ? [o.receipt.billing ? `Payme спрашивал наш сервер: ${o.receipt.billing}` : 'наш сервер Payme не спрашивал'] : []),
    ].join('; ')]);
  }
  if (open.length) db.save();
  if (told.length) alertTeam('payme-refused', 'Payme отменил пополнение, на кошелёк ничего не пришло', told.slice(0, 5));
}

/**
 * Asks Payme about one receipt and credits the order once it is paid. Payme is
 * the source of truth: a receipt it says is paid is credited even if our side
 * had already given up on it — money taken from a card always reaches the wallet.
 */
async function syncReceipt(order) {
  if (!recheckable(order) || checking.has(order.id)) return order;
  checking.add(order.id);
  try {
    const { state } = await paymeApi('receipts.check', { id: order.receipt.id });
    order.receipt.state = state;
    order.receipt.checkedAt = new Date().toISOString();
    if (state === RECEIPT_PAID) {
      if (order.status === 'paid') return order;
      if (order.status === 'expired') alertTeam(`payme-late:${order.id}`, 'Payme: чек оплачен после того, как мы его закрыли — деньги зачислены', [['Счёт', order.id], ['Сумма', `${order.amount} сум`]]);
      order.status = 'pending';
      // The cashbox may have opened its transaction with us already (paymeRpc): that one is kept, so its last question finds it.
      order.payme = { ...(order.payme ?? { id: order.receipt.id }), state: 2, performTime: Date.now() };
      paymeIndexed(order);
      credit(order, 'payme');
    } else if (order.status !== 'pending') {
      db.save();
    } else if (state === RECEIPT_CANCELLED) {
      order.status = 'cancelled';
      db.save();
    } else if (state === 0 && Date.now() - new Date(order.created).getTime() > ORDER_TTL_MS) {
      // Nobody paid it within a day: close it at Payme first, so it cannot be paid later.
      // Only once Payme has taken the cancel is it closed here; until then it stays open and checked.
      try {
        await paymeApi('receipts.cancel', { id: order.receipt.id });
        order.status = 'expired';
      } catch (err) {
        console.warn('[payme receipts] cancel failed, kept open:', err.message);
      }
      db.save();
    } else {
      db.save();
    }
    paymeFailures = 0;
  } catch (err) {
    if (RECEIPT_UNKNOWN(err)) {
      // Not a fault of Payme's: an order whose receipt Payme never had is closed, quietly.
      order.status = order.status === 'paid' ? 'paid' : 'cancelled';
      order.receipt.unknown = true;
      db.save();
      return order;
    }
    console.error('[payme receipts]', err.message);
    // Wrong keys or Payme down for a while: the team hears of it, not only the log.
    if (++paymeFailures >= 5) alertTeam('payme-receipts', 'Payme не отвечает на проверку чеков', [['Ошибка', err.message], ['Подряд', String(paymeFailures)]]);
  } finally {
    checking.delete(order.id);
  }
  return order;
}
let paymeFailures = 0;

/**
 * Every open receipt gets checked in the background, so money arrives even if
 * the app was closed. The longest-unchecked first, so a crowd of abandoned
 * receipts never hides an older one that was paid.
 */
async function sweepReceipts() {
  const due = (orders(), [...db.rowsOf('payments', 'status', 'pending'), ...db.rowsOf('payments', 'status', 'expired')]).filter(recheckable).sort((a, b) => String(a.receipt.checkedAt ?? '').localeCompare(String(b.receipt.checkedAt ?? '')));
  for (const o of due.slice(0, 60)) await syncReceipt(o);
}
if (receiptsOn()) setInterval(() => { sweepReceipts().then(explainRefusals).catch(() => {}); }, Number(process.env.RECEIPT_SWEEP_MS) || 30_000).unref();

const CLICK = {
  serviceId: process.env.CLICK_SERVICE_ID || (DEMO_MODE ? '10001' : ''),
  merchantId: process.env.CLICK_MERCHANT_ID || (DEMO_MODE ? '20001' : ''),
  secret: process.env.CLICK_SECRET_KEY || (DEMO_MODE ? 'demo-click-secret' : ''),
  live: Boolean(process.env.CLICK_SECRET_KEY),
};

/**
 * Uzum Bank and Humo: card acquiring with a signed notification of payment.
 * The checkout link and the callback follow one scheme — HMAC-SHA256 over
 * "order|amount|status|transaction" with the merchant's secret; once a
 * contract is signed, the fields are matched to the acquirer's spec here.
 * Without keys the sandbox drives the same signed callback.
 */
const ACQUIRERS = {
  uzum: {
    name: 'Uzum',
    merchantId: process.env.UZUM_MERCHANT_ID || (DEMO_MODE ? 'demo-uzum' : ''),
    secret: process.env.UZUM_SECRET || (DEMO_MODE ? 'demo-uzum-secret' : ''),
    checkout: process.env.UZUM_CHECKOUT_URL || 'https://www.uzumbank.uz/open-service',
    live: Boolean(process.env.UZUM_SECRET),
  },
  humo: {
    name: 'Humo',
    merchantId: process.env.HUMO_MERCHANT_ID || (DEMO_MODE ? 'demo-humo' : ''),
    secret: process.env.HUMO_SECRET || (DEMO_MODE ? 'demo-humo-secret' : ''),
    checkout: process.env.HUMO_CHECKOUT_URL || 'https://pay.humo.uz/checkout',
    live: Boolean(process.env.HUMO_SECRET),
  },
};
const PROVIDER_NAME = { payme: 'Payme', click: 'Click', uzum: 'Uzum', humo: 'Humo' };

/** A way to top up that can take money now: its keys are set (or the demo's sandbox ones). */
export function topupReady(id) {
  if (id === 'payme') return Boolean(PAYME.key) || receiptsOn();
  if (id === 'click') return Boolean(CLICK.secret);
  return Boolean(ACQUIRERS[id]?.secret);
}
export function acquirerSign(provider, f) {
  return crypto.createHmac('sha256', ACQUIRERS[provider].secret).update(`${f.order_id}|${f.amount}|${f.status}|${f.transaction_id}`).digest('hex');
}

/** Whose cashbox takes the money: ours, or a partner network's. */
function merchantFor(operatorId) {
  if (!operatorId) return { payme: PAYME, click: CLICK, sandbox: !PAYME.live && !CLICK.live };
  const op = db.byId('operators', operatorId);
  if (!isDirect(op)) return null;
  const sandbox = !!op.payout.sandbox;
  return {
    operator: op,
    sandbox,
    payme: op.payout.payme ? { merchantId: op.payout.payme.merchantId, key: op.payout.payme.key, checkout: PAYME.checkout, live: !sandbox } : { key: '' },
    click: op.payout.click ? { serviceId: op.payout.click.serviceId, merchantId: op.payout.click.merchantId, secret: op.payout.click.secret, live: !sandbox } : { secret: '' },
  };
}
const sameMerchant = (order, operatorId) => (order.operatorId ?? null) === (operatorId ?? null);

// Limits and which providers are on: the admin's (server/settings.js).
const MIN_TOPUP_NOW = () => setting('topup.min');
const MAX_TOPUP_NOW = () => setting('topup.max');
const MAX_PENDING_PER_USER = 5;
// A day; tests shorten it (ORDER_TTL_MS) to see what happens after.
const ORDER_TTL_MS = Number(process.env.ORDER_TTL_MS) || 24 * 60 * 60_000;
const PAYME_TIMEOUT_MS = 12 * 60 * 60_000;

export const paymentsApi = express.Router();
paymentsApi.use(express.json());
// Click posts its callbacks as a classic HTML form.
paymentsApi.use(express.urlencoded({ extended: false }));

const orders = () => (db.data.payments ??= []);
const findOrder = id => (orders(), db.byId('payments', id));

/**
 * Orders by their Payme transaction: Payme asks by it on every step of a
 * payment. Read from all orders once, then kept as transactions are made; made
 * again if the list itself was replaced (a reset, a restore).
 */
let paymeIndex = null;
let paymeIndexOf = null;
function paymeOrders(id) {
  if (paymeIndexOf !== orders()) {
    paymeIndex = new Map();
    paymeIndexOf = orders();
    for (const o of paymeIndexOf) if (o.payme?.id) paymeIndexed(o);
  }
  return (paymeIndex.get(String(id)) ?? []).filter(o => o.payme?.id === id);
}
function paymeIndexed(order) {
  if (!paymeIndex || paymeIndexOf !== orders()) return; // built on the next question, with this order in it
  const id = String(order.payme.id);
  const list = paymeIndex.get(id) ?? [];
  if (!list.includes(order)) list.push(order);
  paymeIndex.set(id, list);
}

function viewerOf(req) {
  return db.resolveToken(tokenOf(req))?.account ?? null;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Pending orders nobody paid for within a day stop being payable. */
/** Money records are kept; only long-expired orders nobody paid may go (server/orderKeep.js). */
let prunedAt = 0;
function pruneOrders() {
  // Looking through every order is not for each new one: at most once an hour.
  if (Date.now() - prunedAt < 3600_000) return;
  prunedAt = Date.now();
  const kept = keptOrders(orders());
  if (kept !== orders()) db.data.payments = kept;
}

function expireStale() {
  const now = Date.now();
  orders();
  for (const o of db.rowsOf('payments', 'status', 'pending')) {
    if (!o.payme?.id && !o.click && !o.receipt && now -new Date(o.created).getTime() > ORDER_TTL_MS) {
      o.status = 'expired';
    }
  }
}

function credit(order, provider) {
  if (order.operatorId) {
    // Paid into the network's own cashbox: the driver's balance at that network grows.
    const balance = creditNetwork(order, provider);
    order.status = 'paid';
    order.paidAt = new Date().toISOString();
    db.save();
    const name = db.byId('operators', order.operatorId)?.name ?? order.operatorId;
    emit({
      type: 'wallet.topup',
      portal: 'system',
      actor: PROVIDER_NAME[provider],
      message: `Пополнение баланса сети ${name} через ${PROVIDER_NAME[provider]} · +${order.amount.toLocaleString('ru-RU')} сум — деньги поступили сети`,
      entity: order.userId,
      payload: { amount: order.amount, balance, provider, orderId: order.id, operatorId: order.operatorId, userId: order.userId },
    });
    return;
  }
  const wallet = db.data.wallets[order.walletId];
  if (!wallet) throw new Error('wallet missing');
  wallet.balance += order.amount;
  order.status = 'paid';
  order.paidAt = new Date().toISOString();
  db.save();
  emit({
    type: 'wallet.topup',
    portal: 'system',
    actor: PROVIDER_NAME[provider],
    message: `Пополнение через ${PROVIDER_NAME[provider]} · +${order.amount.toLocaleString('ru-RU')} сум`,
    entity: order.walletId,
    payload: { amount: order.amount, balance: wallet.balance, provider, orderId: order.id },
  });
}

function checkoutUrl(order) {
  const back = `${PUBLIC_URL}/?portal=driver`;
  const m = merchantFor(order.operatorId);
  if (ACQUIRERS[order.provider]) {
    const a = ACQUIRERS[order.provider];
    const sign = crypto.createHmac('sha256', a.secret).update(`${a.merchantId}|${order.id}|${order.amount}`).digest('hex');
    const q = new URLSearchParams({ merchant: a.merchantId, order_id: order.id, amount: String(order.amount), return_url: back, sign });
    return `${a.checkout}?${q}`;
  }
  if (order.receipt?.id) return `${PAYME_RECEIPTS.checkout}/${order.receipt.id}`;
  if (order.provider === 'payme') {
    const params = `m=${m.payme.merchantId};ac.order_id=${order.id};a=${order.amount * 100};c=${back}`;
    return `${PAYME.checkout}/${Buffer.from(params).toString('base64')}`;
  }
  const q = new URLSearchParams({
    service_id: m.click.serviceId,
    merchant_id: m.click.merchantId,
    amount: String(order.amount),
    transaction_param: order.id,
    return_url: back,
  });
  return `https://my.click.uz/services/pay?${q}`;
}

const publicOrder = o => ({
  id: o.id,
  provider: o.provider,
  amount: o.amount,
  status: o.status,
  created: o.created,
  paidAt: o.paidAt ?? null,
  operatorId: o.operatorId ?? null,
});

// ---------------------------------------------------------------------------
// App-facing endpoints
// ---------------------------------------------------------------------------

paymentsApi.get('/providers', (_req, res) => {
  res.json([
    { id: 'payme', name: 'Payme', configured: Boolean(PAYME.key) || receiptsOn(), live: PAYME.live || receiptsOn() },
    { id: 'click', name: 'Click', configured: Boolean(CLICK.secret), live: CLICK.live },
    ...Object.entries(ACQUIRERS).map(([id, a]) => ({ id, name: a.name, configured: Boolean(a.secret), live: a.live })),
  ].map(p => ({ ...p, enabled: setting(`payments.${p.id}`) })));
});

paymentsApi.post('/topup', async (req, res) => {
  const account = viewerOf(req);
  if (!account) return res.status(401).json({ error: 'Не авторизован' });
  if (!['driver', 'business'].includes(account.portal)) return res.status(403).json({ error: 'Нет доступа к этому порталу' });

  const provider = req.body?.provider;
  if (!['payme', 'click', 'uzum', 'humo'].includes(provider)) return res.status(400).json({ error: 'Выберите Payme, Click, Uzum или Humo' });
  if (!setting(`payments.${provider}`)) return res.status(503).json({ error: `${PROVIDER_NAME[provider]} сейчас отключён — выберите другой способ` });
  const MIN_TOPUP = MIN_TOPUP_NOW();
  const MAX_TOPUP = MAX_TOPUP_NOW();
  // A network paid directly: the money goes to its own cashbox.
  const operatorId = req.body?.operatorId ? String(req.body.operatorId) : null;
  if (operatorId && ACQUIRERS[provider]) return res.status(400).json({ error: 'Баланс сети пополняется через Payme или Click' });
  if (operatorId && account.portal !== 'driver') return res.status(403).json({ error: 'Баланс сети пополняет водитель' });
  const merchant = merchantFor(operatorId);
  if (!merchant) return res.status(404).json({ error: 'Эта сеть не принимает оплату напрямую' });
  // Our own Payme cashbox through receipts (Subscribe API), when its keys are set.
  const byReceipt = provider === 'payme' && !operatorId && receiptsOn();
  if (!byReceipt && !(ACQUIRERS[provider] ? ACQUIRERS[provider].secret : provider === 'payme' ? merchant.payme.key : merchant.click.secret)) {
    return res.status(503).json({ error: operatorId ? `${merchant.operator.name} не подключила ${provider === 'payme' ? 'Payme' : 'Click'} — выберите другой способ` : 'Платёжный провайдер не настроен' });
  }
  const amount = Number(req.body?.amount);
  if (!Number.isInteger(amount) || amount < MIN_TOPUP || amount > MAX_TOPUP) {
    return res.status(400).json({ error: `Сумма — целое число от ${MIN_TOPUP.toLocaleString('ru-RU')} до ${MAX_TOPUP.toLocaleString('ru-RU')} сум` });
  }

  expireStale();
  const walletId = account.portal === 'business' ? account.orgId : account.id;
  if (!db.data.wallets[walletId]) return res.status(404).json({ error: 'Кошелёк не найден' });
  if (db.rowsOf('payments', 'userId', account.id).filter(o => o.status === 'pending').length >= MAX_PENDING_PER_USER) {
    return res.status(429).json({ error: 'Слишком много неоплаченных счетов — оплатите или подождите' });
  }

  const order = {
    id: `PAY-${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
    provider,
    userId: account.id,
    walletId,
    ...(operatorId ? { operatorId } : {}),
    amount,
    status: 'pending',
    created: new Date().toISOString(),
    paidAt: null,
    payme: null,
    click: null,
  };

  if (byReceipt) {
    try {
      const { receipt } = await paymeApi('receipts.create', {
        amount: amount * 100,
        account: { order_id: order.id },
        description: `Voli: пополнение баланса ${order.id}`,
        ...fiscalDetail(amount),
      });
      if (!receipt?._id) throw new PaymeApiError('Payme не вернул номер чека');
      // billing: the last thing Payme asked our server about this payment (paymeEndpoint); null — it has not asked.
      order.receipt = { id: receipt._id, state: receipt.state ?? 0, live: RECEIPTS_LIVE, billing: null };
    } catch (err) {
      console.error('[payme receipts]', err.message);
      alertTeam('payme-create', 'Payme: не удалось создать чек для пополнения', [['Ошибка', err.message], ['Сумма', `${amount} сум`]]);
      return res.status(502).json({ error: 'Payme сейчас не отвечает — попробуйте ещё раз или выберите другой способ' });
    }
  }

  orders().unshift(order);
  pruneOrders();
  db.save();

  if (byReceipt) return res.json({ order: publicOrder(order), checkoutUrl: checkoutUrl(order), sandbox: false });
  const live =ACQUIRERS[provider] ? ACQUIRERS[provider].live : provider === 'payme' ? merchant.payme.live : merchant.click.live;
  res.json({ order: publicOrder(order), checkoutUrl: checkoutUrl(order), sandbox: !live });
});

paymentsApi.get('/', async (req, res) => {
  const account = viewerOf(req);
  if (!account) return res.status(401).json({ error: 'Не авторизован' });
  expireStale();
  const mine = db.rowsOf('payments', 'userId', account.id).slice(0, 20);
  // Back from Payme: the driver's open receipts are checked right away.
  await Promise.all(mine.filter(recheckable).slice(0, 5).map(syncReceipt));
  res.json(mine.map(publicOrder));
});

paymentsApi.get('/order/:id', async (req, res) => {
  const account = viewerOf(req);
  if (!account) return res.status(401).json({ error: 'Не авторизован' });
  const order = findOrder(req.params.id);
  // Someone else's order is indistinguishable from a missing one.
  if (!order || (order.userId !== account.id && account.portal !== 'admin')) {
    return res.status(404).json({ error: 'Счёт не найден' });
  }
  await syncReceipt(order);
  res.json({ ...publicOrder(order), ...(order.receipt?.id && order.status === 'pending' ? { checkoutUrl: checkoutUrl(order) } : {}) });
});

// ---------------------------------------------------------------------------
// Payme Merchant API
// ---------------------------------------------------------------------------

class PaymeError extends Error {
  constructor(code, message, data) {
    // Payme wants the message as { ru, uz, en }; Error itself keeps a string.
    super(typeof message === 'object' ? message.ru : message);
    this.code = code;
    this.localized = typeof message === 'object' ? message : { ru: message, uz: message, en: message };
    this.data = data;
  }
}

const paymeMessage = (ru, en = ru, uz = ru) => ({ ru, uz, en });

function paymeOrderFor(account, operatorId) {
  const order = findOrder(String(account?.order_id ?? ''));
  if (!order || order.provider !== 'payme' || !sameMerchant(order, operatorId)) {
    throw new PaymeError(-31050, paymeMessage('Заказ не найден', 'Order not found', 'Buyurtma topilmadi'), 'order_id');
  }
  return order;
}

function paymeTransaction(id, operatorId) {
  const order = paymeOrders(id).find(o => sameMerchant(o, operatorId));
  if (!order) throw new PaymeError(-31003, paymeMessage('Транзакция не найдена', 'Transaction not found', 'Tranzaksiya topilmadi'));
  return order;
}

function paymeTimedOut(order) {
  return Date.now() - order.payme.createTime > PAYME_TIMEOUT_MS;
}

function paymeCancel(order, state, reason) {
  order.payme.state = state;
  order.payme.cancelTime = Date.now();
  order.payme.reason = reason;
  order.status = 'cancelled';
  db.save();
}

const paymeView = order => ({
  create_time: order.payme.createTime,
  perform_time: order.payme.performTime,
  cancel_time: order.payme.cancelTime,
  transaction: order.payme.id,
  state: order.payme.state,
  reason: order.payme.reason,
});

export function paymeRpc(method, params = {}, operatorId = null) {
  switch (method) {
    case 'CheckPerformTransaction': {
      const order = paymeOrderFor(params.account, operatorId);
      if (order.status !== 'pending') {
        throw new PaymeError(-31051, paymeMessage('Заказ уже оплачен или отменён', 'Order is not payable'), 'order_id');
      }
      if (Number(params.amount) !== order.amount * 100) {
        throw new PaymeError(-31001, paymeMessage('Неверная сумма', 'Incorrect amount', 'Noto‘g‘ri summa'));
      }
      return { allow: true };
    }

    case 'CreateTransaction': {
      const existing = paymeOrders(params.id).find(o => sameMerchant(o, operatorId));
      if (existing) {
        if (existing.payme.state !== 1) {
          throw new PaymeError(-31008, paymeMessage('Невозможно выполнить операцию', 'Unable to perform operation'));
        }
        if (paymeTimedOut(existing)) {
          paymeCancel(existing, -1, 4);
          throw new PaymeError(-31008, paymeMessage('Транзакция просрочена', 'Transaction timed out'));
        }
        return { create_time: existing.payme.createTime, transaction: existing.payme.id, state: 1 };
      }

      paymeRpc('CheckPerformTransaction', params, operatorId);
      const order = paymeOrderFor(params.account, operatorId);
      // One order, one Payme transaction: a second attempt means the order is busy.
      if (order.payme?.id) {
        throw new PaymeError(-31050, paymeMessage('По заказу уже есть транзакция', 'Order already has a transaction'), 'order_id');
      }
      order.payme = { id: String(params.id), time: Number(params.time), createTime: Date.now(), performTime: 0, cancelTime: 0, state: 1, reason: null };
      paymeIndexed(order);
      db.save();
      return { create_time: order.payme.createTime, transaction: order.payme.id, state: 1 };
    }

    case 'PerformTransaction': {
      const order = paymeTransaction(String(params.id), operatorId);
      if (order.payme.state === 2) {
        return { transaction: order.payme.id, perform_time: order.payme.performTime, state: 2 };
      }
      if (order.payme.state !== 1) {
        throw new PaymeError(-31008, paymeMessage('Транзакция отменена', 'Transaction cancelled'));
      }
      if (paymeTimedOut(order)) {
        paymeCancel(order, -1, 4);
        throw new PaymeError(-31008, paymeMessage('Транзакция просрочена', 'Transaction timed out'));
      }
      order.payme.state = 2;
      order.payme.performTime = Date.now();
      credit(order, 'payme');
      return { transaction: order.payme.id, perform_time: order.payme.performTime, state: 2 };
    }

    case 'CancelTransaction': {
      const order = paymeTransaction(String(params.id), operatorId);
      if (order.payme.state === 1) {
        paymeCancel(order, -1, Number(params.reason) || null);
      } else if (order.payme.state === 2 && order.operatorId) {
        // A network's top-up comes back only while it is unspent.
        if (!reverseTopUp(order)) throw new PaymeError(-31007, paymeMessage('Средства уже израсходованы', 'Funds already spent'));
        paymeCancel(order, -2, Number(params.reason) || null);
      } else if (order.payme.state === 2) {
        // Refund only what is still in the wallet; money already spent on
        // charging cannot be clawed back automatically.
        const wallet = db.data.wallets[order.walletId];
        if (!wallet || wallet.balance < order.amount) {
          throw new PaymeError(-31007, paymeMessage('Средства уже израсходованы', 'Funds already spent'));
        }
        wallet.balance -= order.amount;
        paymeCancel(order, -2, Number(params.reason) || null);
        emit({
          type: 'wallet.adjust',
          portal: 'system',
          actor: 'Payme',
          message: `Возврат платежа Payme · −${order.amount.toLocaleString('ru-RU')} сум`,
          entity: order.walletId,
          payload: { amount: -order.amount, balance: wallet.balance, orderId: order.id },
        });
      }
      return { transaction: order.payme.id, cancel_time: order.payme.cancelTime, state: order.payme.state };
    }

    case 'CheckTransaction':
      return paymeView(paymeTransaction(String(params.id), operatorId));

    case 'GetStatement': {
      const from = Number(params.from);
      const to = Number(params.to);
      return {
        transactions: orders()
          .filter(o => o.payme && sameMerchant(o, operatorId) && o.payme.createTime >= from && o.payme.createTime <= to)
          .map(o => ({ id: o.payme.id, time: o.payme.time, amount: o.amount * 100, account: { order_id: o.id }, ...paymeView(o) })),
      };
    }

    default:
      throw new PaymeError(-32601, paymeMessage('Метод не найден', 'Method not found'), method);
  }
}

/** Our cashbox at /payme; a partner network's cashbox at /payme/<operatorId>, checked with its own key. */
function paymeEndpoint(req, res) {
  const id = req.body?.id ?? null;
  const reply = body => res.json({ jsonrpc: '2.0', id, ...body });

  const operatorId = req.params.operatorId ?? null;
  // Our cashbox works by receipts, yet Payme may still ask us before it takes the
  // money (receipt states 1 and 3). It signs with the cashbox's own key: refused, the payment is cancelled.
  const keys = [merchantFor(operatorId)?.payme.key, ...(operatorId ? [] : [PAYME_RECEIPTS.key])].filter(Boolean);
  const header = req.get('authorization') || '';
  if (!keys.some(key => safeEqual(header, `Basic ${Buffer.from(`Paycom:${key}`).toString('base64')}`))) {
    if (keys.length) badSignature('Payme', operatorId);
    return reply({ error: { code: -32504, message: paymeMessage('Недостаточно прав', 'Insufficient privileges') } });
  }
  // Which top-up of ours it is about, by the order or by Payme's transaction.
  const about = () => findOrder(String(req.body?.params?.account?.order_id ?? '')) ?? paymeOrders(req.body?.params?.id).find(o => sameMerchant(o, operatorId));
  try {
    const result = paymeRpc(req.body?.method, req.body?.params, operatorId);
    const order = operatorId ? null : about();
    if (order?.receipt) order.receipt.billing = req.body.method;
    reply({ result });
  } catch (err) {
    if (!(err instanceof PaymeError)) {
      console.error('[payme]', err);
      return reply({ error: { code: -32400, message: paymeMessage('Системная ошибка', 'System error') } });
    }
    console.warn('[payme]', req.body?.method, err.code, err.message);
    const order = operatorId ? null : about();
    if (order?.receipt) Object.assign(order.receipt, { billing: req.body.method, refusedByUs: `${req.body.method}: ${err.message} (${err.code})` });
    reply({ error: { code: err.code, message: err.localized, data: err.data } });
  }
}
paymentsApi.post('/payme', paymeEndpoint);
paymentsApi.post('/payme/:operatorId', paymeEndpoint);

// PaymeError carries a localized message object; keep it intact on the wire.
PaymeError.prototype.toJSON = function toJSON() {
  return { code: this.code, message: this.localized, data: this.data };
};

// ---------------------------------------------------------------------------
// Click SHOP API
// ---------------------------------------------------------------------------

export function clickSign(f, withPrepare, secret = CLICK.secret) {
  const parts = [f.click_trans_id, f.service_id, secret, f.merchant_trans_id];
  if (withPrepare) parts.push(f.merchant_prepare_id);
  parts.push(f.amount, f.action, f.sign_time);
  return crypto.createHash('md5').update(parts.map(v => String(v ?? '')).join('')).digest('hex');
}

const clickReply = (f, error, note, extra = {}) => ({
  click_trans_id: f.click_trans_id,
  merchant_trans_id: f.merchant_trans_id,
  ...extra,
  error,
  error_note: note,
});

function clickCommon(f, action, withPrepare, operatorId) {
  const click = merchantFor(operatorId)?.click ?? { secret: '' };
  if (!click.secret || !safeEqual(String(f.sign_string ?? ''), clickSign(f, withPrepare, click.secret))) {
    if (click.secret) badSignature('Click', operatorId);
    return { fail: clickReply(f, -1, 'SIGN CHECK FAILED') };
  }
  if (String(f.service_id) !== String(click.serviceId)) return { fail: clickReply(f, -8, 'Error in request from click') };
  if (String(f.action) !== action) return { fail: clickReply(f, -3, 'Action not found') };
  const order = findOrder(String(f.merchant_trans_id ?? ''));
  if (!order || order.provider !== 'click' || !sameMerchant(order, operatorId)) return { fail: clickReply(f, -5, 'User does not exist') };
  if (order.status === 'paid') return { fail: clickReply(f, -4, 'Already paid') };
  if (order.status !== 'pending') return { fail: clickReply(f, -9, 'Transaction cancelled') };
  if (Math.abs(Number(f.amount) - order.amount) > 0.001) return { fail: clickReply(f, -2, 'Incorrect parameter amount') };
  return { order };
}

export function clickPrepare(f, operatorId = null) {
  const { fail, order } = clickCommon(f, '0', false, operatorId);
  if (fail) return fail;
  if (!order.click) {
    db.data.counters.clickPrepare = (db.data.counters.clickPrepare ?? 0) + 1;
    order.click = { prepareId: db.data.counters.clickPrepare, clickTransId: String(f.click_trans_id) };
    db.save();
  }
  return clickReply(f, 0, 'Success', { merchant_prepare_id: order.click.prepareId });
}

export function clickComplete(f, operatorId = null) {
  const { fail, order } = clickCommon(f, '1', true, operatorId);
  if (fail) return fail;
  // Complete must name the same Click transaction that Prepare did.
  if (!order.click || String(order.click.prepareId) !== String(f.merchant_prepare_id) || String(order.click.clickTransId) !== String(f.click_trans_id)) {
    return clickReply(f, -6, 'Transaction does not exist');
  }
  // Click reports its own failure in `error`; the order is then void.
  if (Number(f.error) < 0) {
    order.status = 'cancelled';
    db.save();
    return clickReply(f, -9, 'Transaction cancelled');
  }
  credit(order, 'click');
  return clickReply(f, 0, 'Success', { merchant_confirm_id: order.click.prepareId });
}

paymentsApi.post('/click/prepare', (req, res) => res.json(clickPrepare(req.body ?? {})));
paymentsApi.post('/click/complete', (req, res) => res.json(clickComplete(req.body ?? {})));
paymentsApi.post('/click/:operatorId/prepare', (req, res) => res.json(clickPrepare(req.body ?? {}, req.params.operatorId)));
paymentsApi.post('/click/:operatorId/complete', (req, res) => res.json(clickComplete(req.body ?? {}, req.params.operatorId)));

// ---------------------------------------------------------------------------
// Uzum and Humo: the acquirer tells us a payment went through, signed.
// ---------------------------------------------------------------------------

export function acquirerNotify(provider, f) {
  const a = ACQUIRERS[provider];
  if (!a?.secret || !safeEqual(String(f.sign ?? ''), acquirerSign(provider, f))) {
    if (a?.secret) badSignature(provider, null);
    return { status: 401, body: { ok: false, error: 'SIGN CHECK FAILED' } };
  }
  const order = findOrder(String(f.order_id ?? ''));
  if (!order || order.provider !== provider) return { status: 404, body: { ok: false, error: 'ORDER NOT FOUND' } };
  if (Math.abs(Number(f.amount) - order.amount) > 0.001) return { status: 400, body: { ok: false, error: 'AMOUNT MISMATCH' } };
  // Notifications repeat: the second "paid" is answered, not credited again.
  if (order.status === 'paid') return { status: 200, body: { ok: true, already: true } };
  if (order.status !== 'pending') return { status: 409, body: { ok: false, error: 'ORDER CLOSED' } };
  order.acquirer = { transactionId: String(f.transaction_id ?? ''), at: new Date().toISOString() };
  if (f.status !== 'paid') {
    order.status = 'cancelled';
    db.save();
    return { status: 200, body: { ok: true, cancelled: true } };
  }
  credit(order, provider);
  return { status: 200, body: { ok: true } };
}
paymentsApi.post('/:provider(uzum|humo)/notify', (req, res) => {
  const r = acquirerNotify(req.params.provider, req.body ?? {});
  res.status(r.status).json(r.body);
});

// ---------------------------------------------------------------------------
// Sandbox: drives the real callback logic when no merchant account exists.
// ---------------------------------------------------------------------------

paymentsApi.post('/order/:id/sandbox-confirm', (req, res) => {
  const account = viewerOf(req);
  if (!account) return res.status(401).json({ error: 'Не авторизован' });
  const order = findOrder(req.params.id);
  if (!order || order.userId !== account.id) return res.status(404).json({ error: 'Счёт не найден' });
  const merchant = merchantFor(order.operatorId);
  const live = ACQUIRERS[order.provider] ? ACQUIRERS[order.provider].live : !merchant || (order.provider === 'payme' ? merchant.payme.live : merchant.click.live);
  if (!DEMO_MODE || live) return res.status(404).json({ error: 'Песочница отключена' });
  const op = order.operatorId ?? null;

  try {
    if (ACQUIRERS[order.provider]) {
      const f = { order_id: order.id, amount: String(order.amount), status: 'paid', transaction_id: crypto.randomBytes(8).toString('hex') };
      const r = acquirerNotify(order.provider, { ...f, sign: acquirerSign(order.provider, f) });
      if (!r.body.ok) throw new Error(r.body.error);
    } else if (order.provider === 'payme') {
      const txId = crypto.randomBytes(12).toString('hex');
      const base = { amount: order.amount * 100, account: { order_id: order.id } };
      paymeRpc('CheckPerformTransaction', base, op);
      paymeRpc('CreateTransaction', { ...base, id: txId, time: Date.now() }, op);
      paymeRpc('PerformTransaction', { id: txId }, op);
    } else {
      const f = {
        click_trans_id: String(Date.now()),
        service_id: merchant.click.serviceId,
        click_paydoc_id: String(Date.now()),
        merchant_trans_id: order.id,
        amount: String(order.amount),
        action: '0',
        error: '0',
        error_note: 'Success',
        sign_time: new Date().toISOString().replace('T', ' ').slice(0, 19),
      };
      const prepared = clickPrepare({ ...f, sign_string: clickSign(f, false, merchant.click.secret) }, op);
      if (prepared.error !== 0) throw new Error(prepared.error_note);
      const done = { ...f, action: '1', merchant_prepare_id: String(prepared.merchant_prepare_id) };
      const completed = clickComplete({ ...done, sign_string: clickSign(done, true, merchant.click.secret) }, op);
      if (completed.error !== 0) throw new Error(completed.error_note);
    }
  } catch (err) {
    return res.status(409).json({ error: err.localized?.ru ?? err.message ?? 'Оплата не прошла' });
  }
  res.json({ order: publicOrder(order), balance: order.operatorId ? netBalance(order.userId, order.operatorId) : db.data.wallets[order.walletId]?.balance ?? null });
});

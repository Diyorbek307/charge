/**
 * Top-up orders are money records: they are kept. Only orders that expired
 * unpaid, which no provider ever touched, go after a month once the list is long.
 * (The list was once cut to 3 000: an order paid slowly could vanish before
 * Payme confirmed it, and a wallet could no longer be checked against its records.)
 */
export const ORDER_LIST_SOFT_MAX = 3000;
export const ORDER_KEEP_UNTOUCHED_MS = 30 * 86_400_000;

const untouched = (o, now) =>
  o.status === 'expired' && !o.payme && !o.click && !o.receipt && !o.acquirer && !o.paidAt && now - Date.parse(o.created) > ORDER_KEEP_UNTOUCHED_MS;

/** The orders to keep: the same list when nothing may go. */
export function keptOrders(list, now = Date.now()) {
  if (list.length <= ORDER_LIST_SOFT_MAX || !list.some(o => untouched(o, now))) return list;
  return list.filter(o => !untouched(o, now));
}

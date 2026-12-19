import { CO, REQ } from '../landing/legal';
import { W, M, INK, MUTED, FONT, sum, wrap } from './act';
import { page, heading, parties, figures, signatures, footer } from './docPage';
import type { VolumePeriod } from './api';

const kwh = (n: number) => `${(Math.round(n * 10) / 10).toLocaleString('ru-RU')} кВт·ч`;
const day = (d: string) => new Date(`${d}T00:00:00+05:00`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Tashkent' });

/**
 * The act of a closed period under the volume contract (server/volume.js):
 * what Voli bought from the network, what Voli drivers charged of it, what is
 * left or went over, and what Voli paid. Both sides sign it; the network's own
 * invoice and e-invoice (ЭСФ) go alongside.
 */
export function drawVolumeAct(p: VolumePeriod, operator: string) {
  const { canvas, ctx } = page();
  heading(ctx, `АКТ СВЕРКИ ОБЪЁМА № ${p.id}`, `за период ${day(p.from)} — ${day(p.to)}`);
  let y = parties(ctx, 250, [
    ['Продавец', [operator]],
    ['Покупатель', REQ],
  ]);
  ctx.font = `400 21px ${FONT}`;
  ctx.fillStyle = INK;
  const basis = p.kwh
    ? `По договору выкупа объёма Покупатель приобрёл у Продавца ${kwh(p.kwh)} зарядки электромобилей на период${p.start ? ' (стартовый объём)' : ''} по цене ${sum(p.price)} за 1 кВт·ч. Стороны подтверждают, сколько из этого объёма израсходовали водители Покупателя на станциях Продавца.`
    : `Объём на этот период по договору выкупа объёма не согласовывался. Зарядки водителей Покупателя на станциях Продавца оплачиваются по факту, по цене ${sum(p.price)} за 1 кВт·ч.`;
  y = wrap(ctx, basis, M, y + 6, W - M * 2, 31) + 18;
  const left = p.left > 0 ? `${kwh(p.left)}${p.carryOut ? ' — переносится на следующий период' : ' — не переносится'}` : '—';
  const paid = p.paidAt ? `${sum(p.paidAmount ?? p.amount)} · ${day(p.paidAt)}${p.paidRef ? ` · п/п ${p.paidRef}` : ''}` : 'не оплачено';
  y = figures(ctx, y, [
    ...(p.kwh ? [['Выкуплено на период', kwh(p.kwh)] as [string, string]] : []),
    ...(p.carriedIn ? [['Перенесено с прошлого периода', kwh(p.carriedIn)] as [string, string]] : []),
    ...(p.kwh ? [['Всего к использованию', kwh(p.total)] as [string, string]] : []),
    ['Израсходовали водители Voli', `${kwh(p.used)} · ${p.sessions.toLocaleString('ru-RU')} зарядок`],
    ...(p.kwh ? [['Остаток', left] as [string, string]] : []),
    ['Сверх объёма, по факту', p.over ? `${kwh(p.over)} · ${sum(p.overAmount)}` : '—'],
    ...(p.kwh ? [['Аванс за объём', sum(p.amount)] as [string, string], ['Оплачено авансом', paid] as [string, string]] : []),
    ['Покупатель доплачивает по факту', sum(p.overAmount)],
  ]);
  ctx.font = `400 20px ${FONT}`;
  ctx.fillStyle = MUTED;
  y = wrap(ctx, 'Израсходованный объём посчитан по показаниям счётчиков станций Продавца; каждая зарядка с датой и кВт·ч доступна обеим сторонам в кабинете сети Voli. Счёт и электронную счёт-фактуру (ЭСФ) выставляет Продавец. Подписывая акт, стороны подтверждают эти данные и не имеют претензий друг к другу.', M, y, W - M * 2, 29) + 70;
  signatures(ctx, y, [
    ['Продавец', operator],
    ['Покупатель', CO],
  ]);
  footer(ctx);
  return canvas;
}

/** Saves the act of a closed period as a one-page PDF. */
export async function downloadVolumeAct(p: VolumePeriod, operator: string) {
  const { default: jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  pdf.addImage(drawVolumeAct(p, operator).toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, 210, 297);
  pdf.save(`akt_sverki_${p.id}.pdf`);
}

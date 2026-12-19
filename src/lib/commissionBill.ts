import { CO, REQ, VAT_RATE } from '../landing/legal';
import { W, M, INK, MUTED, FONT, sum, monthName, lastDay, wrap } from './act';
import { page, heading, parties, figures, signatures, footer } from './docPage';
import { vatOf } from './vatInvoice';

/**
 * One closed month of a network that takes drivers' money straight into its own
 * cashbox (server/direct.js): Voli's commission on those charges, which the
 * network pays Voli by bank transfer.
 */
export interface CommissionBill {
  id: string;
  operator: string;
  month: string;
  charges: number;
  /** What drivers paid for charging at the network's stations, refunds taken off. */
  charged: number;
  commission: number;
  /** The commission as a share of the charges, %. */
  rate: number;
}

const rateText = (b: CommissionBill) => `${b.rate.toLocaleString('ru-RU')}%`;
const service = (b: CommissionBill) =>
  `Услуги по привлечению водителей электромобилей через приложение Voli и сопровождению их зарядок на станциях Заказчика за ${monthName(b.month).replace(/\.$/, '')}: ${b.charges.toLocaleString('ru-RU')} зарядок на ${sum(b.charged)}, вознаграждение ${rateText(b)}.`;

/** The bill: what the network pays Voli for the month, with Voli's bank details. */
function drawBill(b: CommissionBill) {
  const { canvas, ctx } = page();
  const { net, vat, rate } = vatOf(b.commission, VAT_RATE);
  heading(ctx, `СЧЁТ НА ОПЛАТУ № ${b.id}`, `за ${monthName(b.month)} · от ${lastDay(b.month)}`);
  let y = parties(ctx, 250, [
    ['Получатель', REQ],
    ['Плательщик', [b.operator]],
  ]);
  ctx.font = `400 21px ${FONT}`;
  ctx.fillStyle = INK;
  y = wrap(ctx, service(b), M, y + 6, W - M * 2, 31) + 18;
  y = figures(ctx, y, [
    ['Зарядок водителей Voli', b.charges.toLocaleString('ru-RU')],
    ['Оплачено водителями в вашу кассу', sum(b.charged)],
    [`Вознаграждение Voli (${rateText(b)}) без НДС`, sum(net)],
    [rate ? `НДС ${rate}%` : 'НДС', rate ? sum(vat) : 'Без НДС'],
    ['Итого к оплате', sum(b.commission)],
  ]);
  ctx.font = `400 20px ${FONT}`;
  ctx.fillStyle = MUTED;
  y = wrap(ctx, `В назначении платежа укажите номер счёта ${b.id}. Деньги водителей поступили в вашу кассу Payme / Click напрямую; каждая зарядка с датой и суммой — в кабинете сети, раздел «Прямые оплаты». Налоговая счёт-фактура — электронная (ЭСФ), через Didox / soliq.uz.`, M, y, W - M * 2, 29) + 70;
  signatures(ctx, y, [
    ['Руководитель', CO],
    ['Главный бухгалтер', CO],
  ]);
  footer(ctx);
  return canvas;
}

/** The act: the month's service done, for both sides to sign. */
function drawAct(b: CommissionBill) {
  const { canvas, ctx } = page();
  heading(ctx, `АКТ № ${b.id}`, `оказанных услуг за ${monthName(b.month)} · от ${lastDay(b.month)}`);
  let y = parties(ctx, 250, [
    ['Исполнитель', REQ],
    ['Заказчик', [b.operator]],
  ]);
  ctx.font = `400 21px ${FONT}`;
  ctx.fillStyle = INK;
  y = wrap(ctx, `Исполнитель оказал Заказчику ${service(b).charAt(0).toLowerCase()}${service(b).slice(1)}`, M, y + 6, W - M * 2, 31) + 18;
  y = figures(ctx, y, [
    ['Зарядок водителей Voli', b.charges.toLocaleString('ru-RU')],
    ['Оплачено водителями в кассу Заказчика', sum(b.charged)],
    [`Вознаграждение Исполнителя (${rateText(b)}), с НДС`, sum(b.commission)],
  ]);
  ctx.font = `400 21px ${FONT}`;
  ctx.fillStyle = MUTED;
  y = wrap(ctx, 'Услуги оказаны полностью и в срок. Стороны претензий друг к другу не имеют. Данные по каждой зарядке доступны обеим сторонам в кабинете сети Voli.', M, y, W - M * 2, 30) + 70;
  signatures(ctx, y, [
    ['Исполнитель', CO],
    ['Заказчик', b.operator],
  ]);
  footer(ctx);
  return canvas;
}

/** Saves the month's bill and act as one two-page PDF. */
export async function downloadCommissionBill(b: CommissionBill) {
  const { default: jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  pdf.addImage(drawBill(b).toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, 210, 297);
  pdf.addPage();
  pdf.addImage(drawAct(b).toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, 210, 297);
  pdf.save(`schet_akt_${b.id}.pdf`);
}

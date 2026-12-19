import { W, H, M, INK, MUTED, FONT, wrap } from './act';

/** The parts of an A4 page drawn on a canvas, shared by Voli's bills and acts (jsPDF fonts have no Cyrillic). */

export function page() {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#C6F432';
  ctx.fillRect(0, 0, W, 14);
  return { canvas, ctx };
}

export function heading(ctx: CanvasRenderingContext2D, title: string, sub: string) {
  ctx.fillStyle = INK;
  ctx.textAlign = 'center';
  ctx.font = `800 40px ${FONT}`;
  ctx.fillText(title, W / 2, 130);
  ctx.font = `500 24px ${FONT}`;
  ctx.fillStyle = MUTED;
  ctx.fillText(sub, W / 2, 172);
  ctx.textAlign = 'left';
}

export function parties(ctx: CanvasRenderingContext2D, y: number, list: [string, string[]][]) {
  for (const [label, lines] of list) {
    ctx.font = `700 22px ${FONT}`;
    ctx.fillStyle = INK;
    ctx.fillText(label, M, y);
    y += 34;
    ctx.font = `400 21px ${FONT}`;
    ctx.fillStyle = MUTED;
    for (const l of lines) y = wrap(ctx, l, M, y, W - M * 2, 30);
    y += 22;
  }
  return y;
}

/** A table of label and amount; the last row stands out. */
export function figures(ctx: CanvasRenderingContext2D, y: number, rows: [string, string][]) {
  const rowH = 58;
  ctx.strokeStyle = '#d9d9d9';
  ctx.lineWidth = 2;
  rows.forEach(([k, v], i) => {
    const top = y + i * rowH;
    const last = i === rows.length - 1;
    if (last) {
      ctx.fillStyle = '#F1FCD6';
      ctx.fillRect(M, top, W - M * 2, rowH);
    }
    ctx.strokeRect(M, top, W - M * 2, rowH);
    ctx.fillStyle = INK;
    ctx.font = `${last ? 700 : 400} 22px ${FONT}`;
    ctx.fillText(k, M + 20, top + 37);
    ctx.textAlign = 'right';
    ctx.fillText(v, W - M - 20, top + 37);
    ctx.textAlign = 'left';
  });
  return y + rows.length * rowH + 50;
}

export function signatures(ctx: CanvasRenderingContext2D, y: number, pairs: [string, string][]) {
  const col = (W - M * 2 - 60) / 2;
  pairs.forEach(([role, name], i) => {
    const x = M + i * (col + 60);
    ctx.fillStyle = INK;
    ctx.font = `700 22px ${FONT}`;
    ctx.fillText(role, x, y);
    ctx.font = `400 20px ${FONT}`;
    ctx.fillStyle = MUTED;
    ctx.fillText(name, x, y + 32);
    ctx.strokeStyle = '#9a9a9a';
    ctx.beginPath();
    ctx.moveTo(x, y + 120);
    ctx.lineTo(x + col, y + 120);
    ctx.stroke();
    ctx.font = `400 17px ${FONT}`;
    ctx.fillText('подпись / печать', x, y + 146);
  });
}

export function footer(ctx: CanvasRenderingContext2D) {
  ctx.font = `400 16px ${FONT}`;
  ctx.fillStyle = '#9a9a9a';
  ctx.fillText(`Сформировано в Voli · ${new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent' })}`, M, H - 60);
}

/**
 * Error reports to Sentry, when SENTRY_DSN is set; without it nothing is sent
 * and nothing is loaded. Reports carry the error and where it happened — no
 * phone numbers, names, tokens or request bodies.
 */
import * as Sentry from '@sentry/node';
import { alertTeam, describe } from './alerts.js';

const DSN = process.env.SENTRY_DSN || '';
export const monitoring = !!DSN;

/**
 * Addresses the server calls can carry secrets: the Telegram bot token sits in
 * the path, keys and codes in the query. Breadcrumbs and messages keep only
 * the host and a path with any token cut out.
 */
export const scrubUrl = url => String(url ?? '').split(/[?#]/)[0].replace(/\/bot[^/]+/g, '/bot***');
export const scrubText = text => String(text ?? '').replace(/bot\d+:[\w-]+/g, 'bot***').replace(/(Bearer|Token|Basic)\s+[\w.+/=-]+/gi, '$1 ***').replace(/\+?998\d{9}/g, '+998*********');

function scrubBreadcrumb(b) {
  if (b?.data?.url) b.data.url = scrubUrl(b.data.url);
  if (b?.message) b.message = scrubText(b.message);
  return b;
}

if (DSN) {
  Sentry.init({
    dsn: DSN,
    environment: process.env.DEMO_MODE === 'false' ? 'production' : 'demo',
    sendDefaultPii: false,
    tracesSampleRate: 0,
    beforeBreadcrumb: scrubBreadcrumb,
    beforeSend(event) {
      event.breadcrumbs = event.breadcrumbs?.map(scrubBreadcrumb);
      if (event.message) event.message = scrubText(event.message);
      for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrubText(ex.value);
      if (event.request) {
        if (event.request.url) event.request.url = scrubUrl(event.request.url);
        delete event.request.headers;
        delete event.request.cookies;
        delete event.request.data;
        delete event.request.query_string;
      }
      delete event.user;
      return event;
    },
  });
}

/** Sends an error that was caught and handled, so it is still seen, and tells the team. */
export function report(err, where) {
  if (DSN) Sentry.captureException(err, { tags: { where } });
  const d = describe(err);
  void alertTeam(`report:${where}:${d.message}`, WHAT[where] ?? `Ошибка: ${where}`, [['Ошибка', d.message], ...(d.at ? [['Где', d.at]] : [])]);
}
const WHAT = { db: 'База данных не сохраняется', mail: 'Почта не отправляется' };

/** What a failed request is told: the cause in plain words, never the stack or a file path. */
export function errorAnswer(err) {
  const status = Number(err?.status ?? err?.statusCode);
  if (err?.type === 'entity.too.large' || status === 413) return { status: 413, error: 'Слишком большой запрос' };
  if (status >= 400 && status < 500) return { status, error: 'Некорректный запрос' };
  return { status: 500, error: 'Ошибка на сервере — попробуйте ещё раз' };
}

/**
 * Reports what the routes throw and answers in place of Express's own error page,
 * which shows the stack with the server's file paths whenever NODE_ENV is not
 * "production" (Render does not set it). Added after every route.
 */
export function errorHandler(app) {
  app.use((err, req, res, next) => {
    const route = `${req.method} ${req.baseUrl ?? ''}${req.route?.path ?? ''}`;
    const answer = errorAnswer(err);
    // A client's malformed request (a bot's broken %-escape, bad JSON) is not a breakdown.
    if (answer.status >= 500) {
      if (DSN) Sentry.captureException(err, { tags: { where: route } });
      const d = describe(err);
      void alertTeam(`route:${route}:${d.message}`, 'Сервер ответил ошибкой 500', [['Запрос', route], ['Ошибка', d.message], ...(d.at ? [['Где', d.at]] : [])]);
    }
    // Half an answer already left: only Express can close the connection now.
    if (res.headersSent) return next(err);
    res.status(answer.status);
    if (/^\/(api|ocpi)(\/|$)/.test(req.path)) return res.json({ error: answer.error });
    res.type('text/plain').send(answer.error);
  });
}

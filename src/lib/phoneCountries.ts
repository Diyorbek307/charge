/**
 * Countries a driver can pick for the sign-in number. Uzbekistan first and by
 * default; then the neighbours and where drivers come from or travel to.
 * The server takes only these codes (server/sms.js PHONE_CODES), so a code
 * cannot be sent to anywhere in the world.
 */
export interface PhoneCountry { iso: string; name: { ru: string; uz: string; en: string }; dial: string; flag: string; /** digits after the country code */ len: [number, number]; example: string }

export const PHONE_COUNTRIES: PhoneCountry[] = [
  { iso: 'UZ', name: { ru: 'Узбекистан', uz: 'O‘zbekiston', en: 'Uzbekistan' }, dial: '998', flag: '🇺🇿', len: [9, 9], example: '90 123 45 67' },
  { iso: 'KZ', name: { ru: 'Казахстан', uz: 'Qozog‘iston', en: 'Kazakhstan' }, dial: '7', flag: '🇰🇿', len: [10, 10], example: '701 123 45 67' },
  { iso: 'RU', name: { ru: 'Россия', uz: 'Rossiya', en: 'Russia' }, dial: '7', flag: '🇷🇺', len: [10, 10], example: '912 345 67 89' },
  { iso: 'KG', name: { ru: 'Кыргызстан', uz: 'Qirg‘iziston', en: 'Kyrgyzstan' }, dial: '996', flag: '🇰🇬', len: [9, 9], example: '700 123 456' },
  { iso: 'TJ', name: { ru: 'Таджикистан', uz: 'Tojikiston', en: 'Tajikistan' }, dial: '992', flag: '🇹🇯', len: [9, 9], example: '90 123 4567' },
  { iso: 'TM', name: { ru: 'Туркменистан', uz: 'Turkmaniston', en: 'Turkmenistan' }, dial: '993', flag: '🇹🇲', len: [8, 8], example: '65 123456' },
  { iso: 'AZ', name: { ru: 'Азербайджан', uz: 'Ozarbayjon', en: 'Azerbaijan' }, dial: '994', flag: '🇦🇿', len: [9, 9], example: '50 123 45 67' },
  { iso: 'TR', name: { ru: 'Турция', uz: 'Turkiya', en: 'Turkey' }, dial: '90', flag: '🇹🇷', len: [10, 10], example: '501 234 56 78' },
  { iso: 'AE', name: { ru: 'ОАЭ', uz: 'BAA', en: 'UAE' }, dial: '971', flag: '🇦🇪', len: [9, 9], example: '50 123 4567' },
  { iso: 'KR', name: { ru: 'Южная Корея', uz: 'Janubiy Koreya', en: 'South Korea' }, dial: '82', flag: '🇰🇷', len: [9, 10], example: '10 1234 5678' },
  { iso: 'CN', name: { ru: 'Китай', uz: 'Xitoy', en: 'China' }, dial: '86', flag: '🇨🇳', len: [11, 11], example: '131 2345 6789' },
  { iso: 'US', name: { ru: 'США', uz: 'AQSH', en: 'USA' }, dial: '1', flag: '🇺🇸', len: [10, 10], example: '201 555 0123' },
  { iso: 'GB', name: { ru: 'Великобритания', uz: 'Buyuk Britaniya', en: 'United Kingdom' }, dial: '44', flag: '🇬🇧', len: [10, 10], example: '7400 123456' },
  { iso: 'DE', name: { ru: 'Германия', uz: 'Germaniya', en: 'Germany' }, dial: '49', flag: '🇩🇪', len: [10, 11], example: '1512 3456789' },
];

export const DEFAULT_COUNTRY = PHONE_COUNTRIES[0];

/** The country a full number starts with (longest code first: +998 before +9…). */
export function countryOf(full: string): PhoneCountry | null {
  const digits = full.replace(/\D/g, '');
  const byCode = [...PHONE_COUNTRIES].sort((a, b) => b.dial.length - a.dial.length);
  const c = byCode.find(x => digits.startsWith(x.dial)) ?? null;
  // +7 is both: Kazakhstan's numbers go on with 6 or 7, Russia's with anything else.
  if (c?.dial === '7' && digits.length > 1) return PHONE_COUNTRIES.find(x => x.iso === (/[67]/.test(digits[1]) ? 'KZ' : 'RU')) ?? c;
  return c;
}

/** Is this "+<code> <number>" a whole number of one of our countries? */
export function validPhone(full: string): boolean {
  const digits = full.replace(/\D/g, '');
  return PHONE_COUNTRIES.some(c => digits.startsWith(c.dial) && digits.length - c.dial.length >= c.len[0] && digits.length - c.dial.length <= c.len[1]);
}

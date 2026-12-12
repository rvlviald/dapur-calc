/**
 * Market APR history, additive WhatsApp .txt chat importer, and trend computation.
 * Pure functions, importable from both browser ES modules and Node.js.
 */

import {
  normalizeDate,
  formatISODate,
  diffCalendarDays,
  resolveDayMonth,
  resolveWeekday,
  addDays,
  getDayOfWeek,
} from './parser.js';

/**
 * Return APR tier based on 58-day group backtest benchmarks:
 *  - low  : < 105%  (skip)
 *  - mid  : 105–120% (standar)
 *  - good : 120–150% (bagus)
 *  - top  : >= 150%  (sikat)
 */
export function getAprTier(apr) {
  const v = Number(apr) || 0;
  if (v >= 150) return { tier: 'top', label: 'Sikat' };
  if (v >= 120) return { tier: 'good', label: 'Bagus' };
  if (v >= 105) return { tier: 'mid', label: 'Standar' };
  return { tier: 'low', label: 'Skip' };
}

function makeRecordKey(rec) {
  return `${rec.date}|${rec.modal}|${rec.profit}|${rec.cairDate}`;
}

/**
 * Strictly additive + deduplicating merge of market APR snapshots.
 * Existing records are NEVER deleted or overwritten.
 */
export function mergeMarketSnapshots(existingRecords = [], newRecords = []) {
  const byKey = new Map();
  for (const r of existingRecords) {
    if (!r || !r.date || !r.modal || !r.profit || !r.cairDate) continue;
    byKey.set(makeRecordKey(r), r);
  }

  let addedCount = 0;
  let skippedCount = 0;
  for (const r of newRecords) {
    if (!r || !r.date || !r.modal || !r.profit || !r.cairDate) continue;
    const key = makeRecordKey(r);
    if (byKey.has(key)) {
      skippedCount += 1;
      continue;
    }
    byKey.set(key, r);
    addedCount += 1;
  }

  const records = Array.from(byKey.values()).sort((a, b) =>
    a.date !== b.date ? a.date.localeCompare(b.date) : a.modal - b.modal
  );

  return { records, addedCount, skippedCount };
}

/**
 * Convert parsed Calculator offers from a single day into market snapshot records.
 */
export function extractSnapshotsFromOffers(offers, dateISO) {
  const date = formatISODate(normalizeDate(dateISO));
  const out = [];
  for (const o of offers || []) {
    if (!o || o.isWeird || o.modal <= 0 || o.profit <= 0 || !o.cairDate) continue;
    const tenor = Math.max(1, Number(o.tenor) || 1);
    const apr =
      typeof o.apr === 'number' ? o.apr : (o.profit / o.modal / tenor) * 365 * 100;
    if (apr < 20 || apr > 600) continue;
    out.push({
      date,
      modal: Math.trunc(o.modal),
      profit: Math.trunc(o.profit),
      cairDate: o.cairDate,
      tenor,
      apr: Math.round(apr * 100) / 100,
    });
  }
  return out;
}

// Supports Android ("15/10/2026, 11:43 am - Name: text") and iOS ("[15/10/2026, 11.43.00] Name: text")
const WA_MSG_RE =
  /^\[?(\d{1,2})\/(\d{1,2})\/(\d{2,4}),\s*\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?:[\s\u202f]*[ap]m)?\]?\s*(?:-\s*)?([^:]+):\s*(.*)$/i;
const WA_OFFER_RE =
  /^(\d{4,6})\s*\+\s*(\d{2,5})\s*=\s*([0-9/]+|senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\b/i;

/**
 * Parse an exported WhatsApp chat .txt file into deduplicated market APR snapshots.
 */
export function parseWhatsAppChatHistory(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const messages = [];

  for (const line of lines) {
    const m = WA_MSG_RE.exec(line);
    if (m) {
      const dd = Number.parseInt(m[1], 10);
      const mm = Number.parseInt(m[2], 10);
      let yy = Number.parseInt(m[3], 10);
      if (yy < 100) yy += 2000;
      messages.push({
        dateObj: { year: yy, month: mm, day: dd },
        dateISO: formatISODate({ year: yy, month: mm, day: dd }),
        text: m[5],
      });
    } else if (messages.length > 0) {
      messages[messages.length - 1].text += `\n${line}`;
    }
  }

  const rawSnapshots = [];
  for (const msg of messages) {
    if (/rekapan/i.test(msg.text)) continue;
    const msgLines = msg.text.split('\n');
    for (const l of msgLines) {
      const match = WA_OFFER_RE.exec(l.trim());
      if (!match) continue;
      const modal = Number.parseInt(match[1], 10);
      const profit = Number.parseInt(match[2], 10);
      const rhs = match[3].trim();

      if (modal < 1000 || profit < 50 || profit > modal * 0.2) continue;

      let cairObj = null;
      const dm = /^(\d{1,2})\/(\d{1,2})$/.exec(rhs);
      if (dm) {
        cairObj = resolveDayMonth(Number(dm[1]), Number(dm[2]), msg.dateObj);
      } else {
        cairObj = resolveWeekday(rhs, msg.dateObj);
      }
      if (!cairObj) continue;

      const tenor = diffCalendarDays(msg.dateObj, cairObj);
      if (tenor < 1 || tenor > 25) continue;

      const apr = (profit / modal / tenor) * 365 * 100;
      if (apr < 20 || apr > 600) continue;

      rawSnapshots.push({
        date: msg.dateISO,
        modal,
        profit,
        cairDate: formatISODate(cairObj),
        tenor,
        apr: Math.round(apr * 100) / 100,
      });
    }
  }

  return mergeMarketSnapshots([], rawSnapshots).records;
}

function getMondayISO(dateISO) {
  const d = normalizeDate(dateISO);
  const dow = getDayOfWeek(d);
  const diff = dow === 0 ? -6 : 1 - dow;
  return formatISODate(addDays(d, diff));
}

function median(sorted) {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function shortDM(iso) {
  const [, m, d] = iso.split('-');
  return `${d}/${m}`;
}

/**
 * Compute weekly or daily APR market trend series.
 * @param {Array} records
 * @param {'week' | 'day'} granularity
 */
export function computeMarketTrend(records = [], granularity = 'week') {
  const buckets = new Map();
  for (const r of records) {
    if (!r || !r.date || !(r.apr > 0)) continue;
    const key = granularity === 'day' ? r.date : getMondayISO(r.date);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(r.apr);
  }

  const series = Array.from(buckets.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, aprs]) => {
      const sorted = aprs.slice().sort((a, b) => a - b);
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      const avgApr = sum / sorted.length;
      return {
        key,
        label: shortDM(key),
        count: sorted.length,
        avgApr: Math.round(avgApr * 10) / 10,
        medianApr: Math.round(median(sorted) * 10) / 10,
        minApr: Math.round(sorted[0] * 10) / 10,
        maxApr: Math.round(sorted[sorted.length - 1] * 10) / 10,
      };
    });

  const latest = series.length > 0 ? series[series.length - 1] : null;
  const prev = series.length > 1 ? series[series.length - 2] : null;
  const delta = latest && prev ? Math.round((latest.avgApr - prev.avgApr) * 10) / 10 : null;
  const direction =
    delta === null ? 'flat' : delta > 1 ? 'up' : delta < -1 ? 'down' : 'flat';

  return {
    totalRecords: records.length,
    series,
    latest,
    prev,
    delta,
    direction,
  };
}

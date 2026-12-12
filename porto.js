/**
 * Pure portfolio, investor ledger, withdrawal hold, and report helpers for Dapur Calc.
 * Importable from both browser ES modules and Node.js.
 */

import {
  normalizeDate,
  diffCalendarDays,
  formatISODate,
  isWeekendDate,
  nextBusinessDayISO,
  prevBusinessDayISO,
  addDays,
} from './parser.js';

/**
 * Compute derived metrics for a single portfolio entry.
 */
export function enrichPortoEntry(entry) {
  const modal = Math.max(0, Number(entry.modal) || 0);
  const profit = Math.max(0, Number(entry.profit) || 0);
  const invest = normalizeDate(entry.investDate);
  const cair = normalizeDate(entry.cairDate || entry.investDate);
  const tenor = Math.max(1, diffCalendarDays(invest, cair));
  const profitPerDay = profit / tenor;
  const yieldTotal = modal > 0 ? profit / modal : 0;
  const yieldPerDay = modal > 0 ? yieldTotal / tenor : 0;
  const apr = yieldPerDay * 365 * 100;
  const cairISO = formatISODate(cair);
  const isWeekendCair = isWeekendDate(cair);
  const effectiveCairDate = nextBusinessDayISO(cair);

  return {
    id: entry.id || `p-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    investDate: formatISODate(invest),
    cairDate: cairISO,
    effectiveCairDate,
    isWeekendCair,
    modal,
    profit,
    totalCair: modal + profit,
    tenor,
    profitPerDay,
    yieldTotal,
    yieldPerDay,
    apr,
    isCair: Boolean(entry.isCair),
    note: (entry.note || '').trim(),
  };
}

/**
 * Compute aggregate summary across all portfolio entries.
 */
export function computePortoSummary(entries, todayInput = null) {
  const todayISO = formatISODate(normalizeDate(todayInput));

  let activeCount = 0;
  let activeModal = 0;
  let activeProfit = 0;
  let activeProfitPerDay = 0;
  let activeAprNum = 0;
  let activeAprDen = 0;

  let cairCount = 0;
  let cairModal = 0;
  let cairProfit = 0;

  let weightedYieldPerDaySum = 0;
  let weightedAprNum = 0;
  let weightedAprDen = 0;
  let totalModal = 0;
  let totalTenorSum = 0;

  const dueOrOverdue = [];
  let nearestCairDate = null;
  let nearestCairTotal = 0;
  let nearestCairCount = 0;

  for (const raw of entries) {
    const e = enrichPortoEntry(raw);
    totalModal += e.modal;
    totalTenorSum += e.tenor;
    weightedYieldPerDaySum += e.yieldPerDay * e.modal;
    weightedAprNum += e.apr * e.modal * e.tenor;
    weightedAprDen += e.modal * e.tenor;

    if (e.isCair) {
      cairCount += 1;
      cairModal += e.modal;
      cairProfit += e.profit;
    } else {
      activeCount += 1;
      activeModal += e.modal;
      activeProfit += e.profit;
      activeProfitPerDay += e.profitPerDay;
      activeAprNum += e.apr * e.modal * e.tenor;
      activeAprDen += e.modal * e.tenor;

      if (e.cairDate <= todayISO) {
        dueOrOverdue.push(e);
      }

      if (!nearestCairDate || e.cairDate < nearestCairDate) {
        nearestCairDate = e.cairDate;
        nearestCairTotal = e.totalCair;
        nearestCairCount = 1;
      } else if (e.cairDate === nearestCairDate) {
        nearestCairTotal += e.totalCair;
        nearestCairCount += 1;
      }
    }
  }

  const totalCount = activeCount + cairCount;

  return {
    activeCount,
    activeModal,
    activeProfit,
    activeTotalCair: activeModal + activeProfit,
    activeProfitPerDay,
    activeAvgApr: activeAprDen > 0 ? activeAprNum / activeAprDen : 0,
    cairCount,
    cairModal,
    cairProfit,
    cairTotal: cairModal + cairProfit,
    totalCount,
    totalModal,
    totalProfit: activeProfit + cairProfit,
    avgYieldPerDay: totalModal > 0 ? weightedYieldPerDaySum / totalModal : 0,
    avgApr: weightedAprDen > 0 ? weightedAprNum / weightedAprDen : 0,
    avgTenor: totalCount > 0 ? totalTenorSum / totalCount : 0,
    dueOrOverdue,
    nearestCair: nearestCairDate
      ? { date: nearestCairDate, totalCair: nearestCairTotal, count: nearestCairCount }
      : null,
  };
}

/**
 * Compute single-investor cash ledger from portfolio entries & investor mutations.
 * Mutation types:
 *  - 'topup'           : Investor adds capital (+netModal)
 *  - 'withdraw_modal'  : Investor withdraws principal (-netModal)
 *  - 'transfer_profit' : Profit transferred to investor (-profitUnpaid, +profitTransferred)
 *  - 'compound_profit' : Profit rolled into principal (-profitUnpaid, +netModal)
 */
export function computeInvestorLedger(entries, mutations = []) {
  const summary = computePortoSummary(entries);
  let totalTopup = 0;
  let totalWithdrawModal = 0;
  let profitTransferred = 0;
  let profitCompounded = 0;

  for (const m of mutations) {
    const amt = Math.max(0, Number(m.amount) || 0);
    if (m.type === 'topup') totalTopup += amt;
    else if (m.type === 'withdraw_modal') totalWithdrawModal += amt;
    else if (m.type === 'transfer_profit') profitTransferred += amt;
    else if (m.type === 'compound_profit') profitCompounded += amt;
  }

  const netModalInvestor = totalTopup + profitCompounded - totalWithdrawModal;
  const profitUnpaid = summary.cairProfit - profitTransferred - profitCompounded;
  const estimatedCashOnHand = Math.max(0, netModalInvestor + Math.max(0, profitUnpaid) - summary.activeModal);

  return {
    totalTopup,
    totalWithdrawModal,
    netModalInvestor,
    realizedProfit: summary.cairProfit,
    activeProfit: summary.activeProfit,
    profitTransferred,
    profitCompounded,
    profitUnpaid,
    activeModal: summary.activeModal,
    estimatedCashOnHand,
  };
}

/**
 * Evaluate an active withdrawal plan against weekend bank rules and active portfolio maturities.
 * @param {{ id?: string, targetDate: string, amount: number, kind?: 'profit' | 'modal' | 'mixed', note?: string } | null} plan
 * @param {Array} entries
 * @param {number} currentCash Available cash today (uangGue + saldoBandar)
 * @param {string} [todayInput]
 */
export function computeWithdrawalStatus(plan, entries, currentCash = 0, todayInput = null) {
  if (!plan || !plan.targetDate || !(Number(plan.amount) > 0)) {
    return null;
  }

  const todayISO = formatISODate(normalizeDate(todayInput));
  const targetDate = formatISODate(normalizeDate(plan.targetDate));
  const amount = Math.max(0, Number(plan.amount) || 0);
  const isTargetWeekend = isWeekendDate(targetDate);
  const deadlineDate = prevBusinessDayISO(targetDate);
  const daysLeft = diffCalendarDays(todayISO, targetDate);

  let incomingBeforeDeadline = 0;
  let incomingCount = 0;

  for (const raw of entries) {
    const e = enrichPortoEntry(raw);
    if (e.isCair) continue;
    if (e.effectiveCairDate <= deadlineDate) {
      incomingBeforeDeadline += e.totalCair;
      incomingCount += 1;
    }
  }

  const holdAmount = Math.max(0, amount - incomingBeforeDeadline);
  const availCash = Math.max(0, Number(currentCash) || 0);
  const shortfall = Math.max(0, holdAmount - availCash);
  const freeToInvestLong = Math.max(0, availCash - holdAmount);

  return {
    targetDate,
    deadlineDate,
    isTargetWeekend,
    daysLeft,
    amount,
    kind: plan.kind || 'mixed',
    note: (plan.note || '').trim(),
    incomingBeforeDeadline,
    incomingCount,
    holdAmount,
    freeToInvestLong,
    shortfall,
    isSafe: shortfall === 0,
  };
}

function fmtRp(rawVal, unit = 1000) {
  const rp = Math.round((Number(rawVal) || 0) * unit);
  const sign = rp < 0 ? '-' : '';
  return `${sign}Rp ${Math.abs(rp).toLocaleString('id-ID')}`;
}

function fmtShortDM(iso) {
  const [, m, d] = String(iso || '').split('-');
  return d && m ? `${d}/${m}` : iso || '-';
}

function fmtPct(val) {
  return `${(Number(val) || 0).toFixed(1).replace('.', ',')}%`;
}

/**
 * Compute start/end ISO dates for a named report period.
 */
export function getReportPeriodRange(period, todayInput = null, customStart = '', customEnd = '') {
  const today = normalizeDate(todayInput);
  const todayISO = formatISODate(today);

  if (period === 'week') {
    const dt = new Date(Date.UTC(today.year, today.month - 1, today.day));
    const dow = dt.getUTCDay();
    const diffToMon = dow === 0 ? -6 : 1 - dow;
    const start = addDays(today, diffToMon);
    return { start: formatISODate(start), end: todayISO, label: `Minggu ini (${fmtShortDM(formatISODate(start))} – ${fmtShortDM(todayISO)})` };
  }
  if (period === 'month') {
    const start = formatISODate({ year: today.year, month: today.month, day: 1 });
    return { start, end: todayISO, label: `Bulan ini (${fmtShortDM(start)} – ${fmtShortDM(todayISO)})` };
  }
  if (period === 'lastMonth') {
    const prevMonth = today.month === 1 ? 12 : today.month - 1;
    const prevYear = today.month === 1 ? today.year - 1 : today.year;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    const start = formatISODate({ year: prevYear, month: prevMonth, day: 1 });
    const end = formatISODate({ year: prevYear, month: prevMonth, day: lastDay });
    return { start, end, label: `Bulan lalu (${fmtShortDM(start)} – ${fmtShortDM(end)})` };
  }
  if (period === 'custom' && customStart && customEnd) {
    return { start: customStart, end: customEnd, label: `${fmtShortDM(customStart)} – ${fmtShortDM(customEnd)}` };
  }
  return { start: '0000-01-01', end: '9999-12-31', label: 'Semua Periode' };
}

/**
 * Build a clean WhatsApp-ready investor report for the chosen period.
 */
export function buildInvestorReport({
  entries = [],
  mutations = [],
  period = 'month',
  customStart = '',
  customEnd = '',
  unit = 1000,
  today = null,
}) {
  const range = getReportPeriodRange(period, today, customStart, customEnd);
  const enriched = entries.map(enrichPortoEntry);
  const allSummary = computePortoSummary(enriched, today);
  const ledger = computeInvestorLedger(enriched, mutations);

  const periodCair = enriched.filter(
    (e) => e.isCair && e.cairDate >= range.start && e.cairDate <= range.end
  );
  const activeEntries = enriched
    .filter((e) => !e.isCair)
    .sort((a, b) => a.cairDate.localeCompare(b.cairDate));

  const periodMutations = mutations
    .filter((m) => m.date >= range.start && m.date <= range.end)
    .sort((a, b) => a.date.localeCompare(b.date));

  const periodProfit = periodCair.reduce((acc, e) => acc + e.profit, 0);
  const periodModalTurned = periodCair.reduce((acc, e) => acc + e.modal, 0);
  let periodAprNum = 0;
  let periodAprDen = 0;
  for (const e of periodCair) {
    periodAprNum += e.apr * e.modal * e.tenor;
    periodAprDen += e.modal * e.tenor;
  }
  const periodAvgApr = periodAprDen > 0 ? periodAprNum / periodAprDen : allSummary.avgApr;

  const lines = [];
  lines.push('*LAPORAN PORTOFOLIO DAPUR*');
  lines.push(`Periode: ${range.label}`);
  lines.push('');
  lines.push('*RINGKASAN*');
  if (ledger.netModalInvestor > 0) {
    lines.push(`• Modal Investor : ${fmtRp(ledger.netModalInvestor, unit)}`);
  }
  lines.push(`• Sedang Berjalan : ${fmtRp(allSummary.activeModal, unit)} (${allSummary.activeCount} dapur)`);
  lines.push(`• Est. Profit Aktif : ${fmtRp(allSummary.activeProfit, unit)}`);
  lines.push(`• Profit Cair (${period === 'all' ? 'total' : 'periode'}) : ${fmtRp(periodProfit, unit)} (${periodCair.length} dapur)`);
  lines.push(`• Rata-rata Bunga : ${fmtPct(periodAvgApr)}/thn`);
  if (ledger.profitTransferred > 0 || ledger.profitUnpaid > 0) {
    lines.push(`• Profit Sudah Di-TF : ${fmtRp(ledger.profitTransferred, unit)}`);
    lines.push(`• Profit Belum Di-TF : ${fmtRp(Math.max(0, ledger.profitUnpaid), unit)}`);
  }

  if (activeEntries.length > 0) {
    lines.push('');
    lines.push('*DAPUR AKTIF (NUNGGU CAIR)*');
    activeEntries.forEach((e, idx) => {
      const wk = e.isWeekendCair ? ' (wknd)' : '';
      lines.push(
        `${idx + 1}. ${fmtShortDM(e.cairDate)}${wk} • ${fmtRp(e.modal, unit)} (+${fmtRp(e.profit, unit)} | ${fmtPct(e.apr)}/thn)`
      );
    });
    lines.push(`Total akan cair : *${fmtRp(allSummary.activeTotalCair, unit)}*`);
  }

  if (periodCair.length > 0 && period !== 'all') {
    lines.push('');
    lines.push(`*SUDAH CAIR (${periodCair.length} dapur · modal ${fmtRp(periodModalTurned, unit)})*`);
    periodCair
      .slice()
      .sort((a, b) => a.cairDate.localeCompare(b.cairDate))
      .forEach((e, idx) => {
        lines.push(
          `${idx + 1}. ${fmtShortDM(e.cairDate)} • ${fmtRp(e.modal, unit)} (+${fmtRp(e.profit, unit)} | ${fmtPct(e.apr)}/thn)`
        );
      });
  }

  if (periodMutations.length > 0) {
    const typeLabel = {
      topup: 'Top-up Modal',
      withdraw_modal: 'Tarik Modal',
      transfer_profit: 'TF Profit',
      compound_profit: 'Compounding',
    };
    lines.push('');
    lines.push('*MUTASI INVESTOR*');
    periodMutations.forEach((m) => {
      const note = m.note ? ` (${m.note})` : '';
      lines.push(`• ${fmtShortDM(m.date)} · ${typeLabel[m.type] || m.type}: ${fmtRp(m.amount, unit)}${note}`);
    });
  }

  return lines.join('\n');
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGroupMessage,
  buildReplyText,
  buildMyLinesOnly,
  isWeekendDate,
  prevBusinessDayISO,
  nextBusinessDayISO,
} from '../parser.js';
import {
  optimizeSelection,
  computeSummary,
  isBetterState,
} from '../optimizer.js';
import {
  enrichPortoEntry,
  computePortoSummary,
  computeLast30DaysMetrics,
  computeInvestorLedger,
  computeWithdrawalStatus,
  computeMultiWithdrawalStatus,
  expandWithdrawalOccurrences,
  buildInvestorReport,
} from '../porto.js';
import {
  getAprTier,
  mergeMarketSnapshots,
  parseWhatsAppChatHistory,
  computeMarketTrend,
} from '../market.js';

const TODAY = '2026-11-15';

test('Parser: standard available line', () => {
  const res = parseGroupMessage('12800 + 300 = 25/11', { today: TODAY, myTag: 'vivi' });
  assert.equal(res.offers.length, 1);
  const o = res.offers[0];
  assert.equal(o.modal, 12800);
  assert.equal(o.profit, 300);
  assert.equal(o.cairDate, '2026-11-25');
  assert.equal(o.tenor, 10);
  assert.equal(o.available, true);
  assert.equal(o.takenBy, null);
  assert.equal(o.isWeird, false);
});

test('Parser: no space before my tag', () => {
  const res = parseGroupMessage('13650 + 350 =24/11vivi', { today: TODAY, myTag: 'vivi' });
  assert.equal(res.offers.length, 1);
  const o = res.offers[0];
  assert.equal(o.tenor, 9);
  assert.equal(o.takenBy, 'vivi');
  assert.equal(o.isMine, true);
  assert.equal(o.available, false);
});

test('Parser: multi-word claimer', () => {
  const res = parseGroupMessage('28300 + 850 =25/11 denis sharing liana', {
    today: TODAY,
    myTag: 'vivi',
  });
  assert.equal(res.offers.length, 1);
  assert.equal(res.offers[0].takenBy, 'denis sharing liana');
  assert.equal(res.offers[0].isMine, false);
  assert.equal(res.offers[0].available, false);
});

test('Parser: Indonesian weekday word (rabu) resolves to next Wednesday and marked estimated', () => {
  const res = parseGroupMessage('7800 + 250  =rabu', { today: TODAY, myTag: 'vivi' });
  assert.equal(res.offers.length, 1);
  const o = res.offers[0];
  assert.equal(o.cairDate, '2026-11-18');
  assert.equal(o.tenor, 3);
  assert.equal(o.isEstimated, true);
  assert.equal(o.available, true);
});

test('Parser: same weekday as today (minggu) resolves to +7 days', () => {
  const res = parseGroupMessage('4800+200=minggu dewi atun', { today: TODAY, myTag: 'vivi' });
  assert.equal(res.offers.length, 1);
  assert.equal(res.offers[0].cairDate, '2026-11-22');
  assert.equal(res.offers[0].tenor, 7);
  assert.equal(res.offers[0].takenBy, 'dewi atun');
});

test('Parser: ignores Cancel, recap block, and recap-shaped lines', () => {
  const msg = [
    '9800 Cancel',
    '🌸Rekapan PO🌸',
    '03/10=7200+250=12/10 risti✅',
    '',
    '12800 + 300 = 25/11 ✅',
  ].join('\n');
  const res = parseGroupMessage(msg, { today: TODAY, myTag: 'vivi' });
  assert.equal(res.offers.length, 1);
  assert.equal(res.offers[0].modal, 12800);
  assert.equal(res.offers[0].available, true);
  assert.equal(res.offers[0].takenBy, null);
});

test('Parser: weird numbers flagged Angka aneh and not auto-selected', () => {
  const res = parseGroupMessage('1400 + 400 =23/11', { today: TODAY, myTag: 'vivi' });
  assert.equal(res.offers.length, 1);
  const o = res.offers[0];
  assert.equal(o.isWeird, true);
  const opt = optimizeSelection(res.offers, { uangGue: 50000, saldoBandar: 0 });
  assert.equal(opt.selectedOffers.length, 0);
});

test('Parser: strips WhatsApp export prefix and parses', () => {
  const res = parseGroupMessage(
    '[11/15/26, 12:00:31 PM] You: 14300 + 400 =25/11 vivi',
    { today: TODAY, myTag: 'vivi' }
  );
  assert.equal(res.offers.length, 1);
  assert.equal(res.offers[0].modal, 14300);
  assert.equal(res.offers[0].profit, 400);
  assert.equal(res.offers[0].takenBy, 'vivi');
  assert.equal(res.offers[0].isMine, true);
});

test('Parser: December to January rollover', () => {
  const res = parseGroupMessage('10000 + 300 = 05/01', {
    today: '2026-12-28',
    myTag: 'vivi',
  });
  assert.equal(res.offers[0].cairDate, '2027-01-05');
  assert.equal(res.offers[0].tenor, 8);
});

test('Optimizer: brute-force agreement across 250 random instances', () => {
  // Deterministic PRNG for reproducible tests
  let seed = 123456789;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let trial = 0; trial < 250; trial += 1) {
    const n = 1 + Math.floor(rand() * 13); // 1..13
    const offers = [];
    let totalModalAll = 0;
    for (let i = 0; i < n; i += 1) {
      const modal = (5 + Math.floor(rand() * 40)) * 100;
      const profit = Math.max(10, Math.round(modal * (0.015 + rand() * 0.03)));
      const tenor = 1 + Math.floor(rand() * 14);
      totalModalAll += modal;
      offers.push({
        id: `o-${i}`,
        lineIndex: i,
        modal,
        profit,
        tenor,
        profitPerDay: profit / tenor,
        available: true,
        isWeird: false,
      });
    }

    const capacity = Math.floor(rand() * (totalModalAll * 1.1));
    const uangGue = Math.floor(capacity * 0.7);
    const saldoBandar = capacity - uangGue;
    const mode = trial % 2 === 0 ? 'perDay' : 'total';

    const dpRes = optimizeSelection(offers, { uangGue, saldoBandar, mode });

    // Brute force
    let bestBrute = { value: 0, profit: 0, modal: 0, count: 0 };
    const totalMasks = 1 << n;
    for (let mask = 0; mask < totalMasks; mask += 1) {
      let m = 0;
      let p = 0;
      let v = 0;
      let c = 0;
      for (let i = 0; i < n; i += 1) {
        if (mask & (1 << i)) {
          m += offers[i].modal;
          if (m > capacity) break;
          p += offers[i].profit;
          v += mode === 'total' ? offers[i].profit : offers[i].profitPerDay;
          c += 1;
        }
      }
      if (m <= capacity) {
        const cand = { value: v, profit: p, modal: m, count: c };
        if (isBetterState(cand, bestBrute)) {
          bestBrute = cand;
        }
      }
    }

    const dpValue =
      mode === 'total'
        ? dpRes.summary.totalProfit
        : dpRes.summary.totalProfitPerDay;
    assert.ok(
      Math.abs(dpValue - bestBrute.value) < 1e-6,
      `Trial ${trial} (${mode}): DP=${dpValue} vs Brute=${bestBrute.value}`
    );
    assert.equal(dpRes.summary.totalModal, bestBrute.modal);
    assert.equal(dpRes.summary.count, bestBrute.count);
  }
});

test('Optimizer: capacity 0 and capacity >= sum of all modal', () => {
  const offers = [
    { id: '1', lineIndex: 0, modal: 10000, profit: 300, tenor: 5, profitPerDay: 60, available: true, isWeird: false },
    { id: '2', lineIndex: 1, modal: 15000, profit: 450, tenor: 5, profitPerDay: 90, available: true, isWeird: false },
  ];

  const zeroRes = optimizeSelection(offers, { uangGue: 0, saldoBandar: 0 });
  assert.equal(zeroRes.selectedOffers.length, 0);

  const fullRes = optimizeSelection(offers, { uangGue: 30000, saldoBandar: 0 });
  assert.equal(fullRes.selectedOffers.length, 2);
  assert.equal(fullRes.summary.totalModal, 25000);
});

test('Optimizer: topup calculation', () => {
  const summary1 = computeSummary([{ modal: 30000, profit: 900, profitPerDay: 90 }], {
    uangGue: 40000,
    saldoBandar: 12000,
  });
  assert.equal(summary1.topup, 18000);
  assert.equal(summary1.exceedsCapacity, false);

  const summary2 = computeSummary([{ modal: 10000, profit: 300, profitPerDay: 30 }], {
    uangGue: 5000,
    saldoBandar: 12000,
  });
  assert.equal(summary2.topup, 0);
  assert.equal(summary2.sisaUang, 5000);
});

test('Reply text: leaves unselected lines byte-for-byte identical', () => {
  const original = [
    'selamat siang semua 🌸',
    '',
    '12800 + 300 = 25/11',
    '11900 + 250 = 24/11 endang✅',
    '13800 + 350 =25/11',
    '',
    '9800 Cancel',
  ].join('\n');

  const reply = buildReplyText(original, new Set([2, 4]), 'vivi');
  const origLines = original.split('\n');
  const replyLines = reply.split('\n');

  assert.equal(replyLines.length, origLines.length);
  assert.equal(replyLines[0], origLines[0]);
  assert.equal(replyLines[1], '');
  assert.equal(replyLines[2], '12800 + 300 = 25/11 vivi');
  assert.equal(replyLines[3], '11900 + 250 = 24/11 endang✅');
  assert.equal(replyLines[4], '13800 + 350 =25/11 vivi');
  assert.equal(replyLines[5], '');
  assert.equal(replyLines[6], '9800 Cancel');

  const mineOnly = buildMyLinesOnly(original, new Set([2, 4]), 'vivi');
  assert.equal(mineOnly, '12800 + 300 = 25/11 vivi\n13800 + 350 =25/11 vivi');
});

test('Porto: enrichPortoEntry calculates tenor, profitPerDay, and yieldPerDay', () => {
  const e = enrichPortoEntry({
    investDate: '2026-11-16',
    cairDate: '2026-11-26',
    modal: 14000,
    profit: 350,
    isCair: false,
    note: 'Dapur tes',
  });
  assert.equal(e.tenor, 10);
  assert.equal(e.totalCair, 14350);
  assert.equal(e.profitPerDay, 35);
  assert.ok(Math.abs(e.yieldTotal - 0.025) < 1e-9);
  assert.ok(Math.abs(e.yieldPerDay - 0.0025) < 1e-9);
});

test('Porto: computePortoSummary aggregates active vs cair and weighted avg yield', () => {
  const summary = computePortoSummary([
    { investDate: '2026-11-06', cairDate: '2026-11-14', modal: 10000, profit: 300, isCair: true },
    { investDate: '2026-11-16', cairDate: '2026-11-26', modal: 20000, profit: 500, isCair: false },
  ]);
  assert.equal(summary.cairCount, 1);
  assert.equal(summary.cairModal, 10000);
  assert.equal(summary.cairProfit, 300);
  assert.equal(summary.activeCount, 1);
  assert.equal(summary.activeModal, 20000);
  assert.equal(summary.activeProfit, 500);
  assert.equal(summary.totalModal, 30000);
  assert.equal(summary.totalProfit, 800);
  assert.ok(summary.avgYieldPerDay > 0);
});

test('Business day helpers: weekend detection & Friday/Monday shifts', () => {
  // 2026-12-12 is Saturday, 2026-12-13 is Sunday
  assert.equal(isWeekendDate('2026-12-12'), true);
  assert.equal(isWeekendDate('2026-12-13'), true);
  assert.equal(isWeekendDate('2026-12-14'), false);
  assert.equal(prevBusinessDayISO('2026-12-12'), '2026-12-11');
  assert.equal(prevBusinessDayISO('2026-12-13'), '2026-12-11');
  assert.equal(nextBusinessDayISO('2026-12-12'), '2026-12-14');
  assert.equal(nextBusinessDayISO('2026-12-13'), '2026-12-14');
});

test('Optimizer: minApr filter skips low-APR offers', () => {
  const res = parseGroupMessage(
    ['10000 + 200 = 25/11', '10000 + 350 = 22/11'].join('\n'),
    { today: '2026-11-15', myTag: 'vivi' }
  );
  // First offer: 200/10000 / 10 * 365 = 73% APR
  // Second offer: 350/10000 / 7 * 365 = 182.5% APR
  const opt = optimizeSelection(res.offers, {
    uangGue: 50000,
    saldoBandar: 0,
    minApr: 105,
  });
  assert.equal(opt.selectedOffers.length, 1);
  assert.equal(opt.selectedOffers[0].profit, 350);
});

test('Optimizer: withdrawal hold allows short offers before deadline but holds cash against long offers', () => {
  // Today: 2026-12-11 (Fri). Withdrawal deadline: 2026-12-16 (Wed).
  // Capacity = 20000, holdAmount = 15000 => maxLongCapacity = 5000.
  const res = parseGroupMessage(
    [
      '10000 + 200 = 15/12', // matures Tue 15/12 <= deadline 16/12 (ALLOWED!)
      '12000 + 400 = 20/12', // matures Sun 20/12 -> Mon 21/12 > deadline (BLOCKED because 12000 > 5000)
      '4000 + 150 = 18/12',  // matures Fri 18/12 > deadline (ALLOWED because 4000 <= 5000)
    ].join('\n'),
    { today: '2026-12-11', myTag: 'vivi' }
  );
  const opt = optimizeSelection(res.offers, {
    uangGue: 20000,
    saldoBandar: 0,
    holdAmount: 15000,
    holdDeadline: '2026-12-16',
  });
  const modals = opt.selectedOffers.map((o) => o.modal).sort((a, b) => a - b);
  assert.deepEqual(modals, [4000, 10000]);
  assert.equal(opt.summary.violatesHold, false);
});

test('Investor ledger & withdrawal status calculations', () => {
  const entries = [
    { investDate: '2026-12-01', cairDate: '2026-12-08', modal: 10000, profit: 300, isCair: true },
    { investDate: '2026-12-10', cairDate: '2026-12-16', modal: 10000, profit: 250, isCair: false },
  ];
  const mutations = [
    { id: 'm1', type: 'topup', date: '2026-12-01', amount: 30000 },
    { id: 'm2', type: 'transfer_profit', date: '2026-12-09', amount: 200 },
    { id: 'm3', type: 'withdraw_modal', date: '2026-12-09', amount: 5000 },
  ];
  const ledger = computeInvestorLedger(entries, mutations);
  assert.equal(ledger.netModalInvestor, 25000);
  assert.equal(ledger.realizedProfit, 300);
  assert.equal(ledger.profitTransferred, 200);
  assert.equal(ledger.profitUnpaid, 100);

  // Target withdrawal on Saturday 2026-12-19 => deadline Friday 2026-12-18
  // Active entry matures 2026-12-16 (10250) <= 18/12, so holdAmount = 15000 - 10250 = 4750
  const hold = computeWithdrawalStatus(
    { targetDate: '2026-12-19', amount: 15000 },
    entries,
    10000,
    '2026-12-12'
  );
  assert.equal(hold.isTargetWeekend, true);
  assert.equal(hold.deadlineDate, '2026-12-18');
  assert.equal(hold.incomingBeforeDeadline, 10250);
  assert.equal(hold.holdAmount, 4750);
  assert.equal(hold.isSafe, true);

  const report = buildInvestorReport({
    entries,
    mutations,
    period: 'month',
    unit: 1000,
    today: '2026-12-12',
  });
  assert.ok(report.includes('*LAPORAN PORTOFOLIO DAPUR*'));
  assert.ok(report.includes('*MUTASI INVESTOR*'));
});

test('Market history: additive merge never deletes old data & WA parser works', () => {
  const oldData = [
    { date: '2026-10-15', modal: 18500, profit: 600, cairDate: '2026-10-23', tenor: 8, apr: 147.97 },
  ];
  const waSample = [
    '15/10/2026, 11:43 am - Liana 54: 18500 + 600 =23/10',
    '14000 + 400 =23/10',
    '22/10/2026, 12:10 pm - Liana 54: 10500 + 300 =29/10',
  ].join('\n');

  const parsed = parseWhatsAppChatHistory(waSample);
  assert.equal(parsed.length, 3);

  const merged = mergeMarketSnapshots(oldData, parsed);
  assert.equal(merged.records.length, 3);
  assert.equal(merged.addedCount, 2);
  assert.equal(merged.skippedCount, 1);

  // Re-importing a partial file must NOT lose older records
  const partialMerged = mergeMarketSnapshots(merged.records, [parsed[2]]);
  assert.equal(partialMerged.records.length, 3);
  assert.equal(partialMerged.addedCount, 0);

  const trend = computeMarketTrend(merged.records, 'week');
  assert.equal(trend.series.length, 2);
  assert.equal(getAprTier(95).tier, 'low');
  assert.equal(getAprTier(115).tier, 'mid');
  assert.equal(getAprTier(135).tier, 'good');
  assert.equal(getAprTier(165).tier, 'top');
});

test('Recurring & multiple withdrawal plans (GCal / Wolf Habit style) + 30-day metrics', () => {
  // Monthly recurring withdrawal: 10000 on 25th, 3 times
  const monthlyPlan = {
    id: 'w1',
    targetDate: '2026-12-25',
    amount: 10000,
    kind: 'modal',
    recurrence: { frequency: 'monthly', interval: 1, endType: 'count', count: 3 },
  };
  const occs = expandWithdrawalOccurrences(monthlyPlan, '2026-12-12', 365, 10);
  assert.equal(occs.length, 3);
  assert.deepEqual(
    occs.map((o) => o.targetDate),
    ['2026-12-25', '2027-01-25', '2027-02-25']
  );

  // Weekly recurring on Mon & Fri, 4 occurrences
  const weeklyPlan = {
    id: 'w2',
    targetDate: '2026-12-14', // Monday
    amount: 5000,
    kind: 'profit',
    recurrence: { frequency: 'weekly', interval: 1, daysOfWeek: [1, 5], endType: 'count', count: 4 },
  };
  const wOccs = expandWithdrawalOccurrences(weeklyPlan, '2026-12-12', 90, 10);
  assert.equal(wOccs.length, 4);
  assert.deepEqual(
    wOccs.map((o) => o.targetDate),
    ['2026-12-14', '2026-12-18', '2026-12-21', '2026-12-25']
  );

  // Multi-plan status picks nearest occurrence (2026-12-14)
  const multi = computeMultiWithdrawalStatus([monthlyPlan, weeklyPlan], [], 10000, '2026-12-12');
  assert.equal(multi.targetDate, '2026-12-14');
  assert.equal(multi.amount, 5000);
  assert.equal(multi.upcomingCount, 7);

  // Last 30 days metrics
  const entries = [
    { investDate: '2026-10-01', cairDate: '2026-10-08', modal: 10000, profit: 300, isCair: true }, // outside 30d
    { investDate: '2026-11-20', cairDate: '2026-11-28', modal: 10000, profit: 250, isCair: true }, // inside 30d
    { investDate: '2026-12-08', cairDate: '2026-12-16', modal: 10000, profit: 250, isCair: false }, // inside 30d
  ];
  const m30 = computeLast30DaysMetrics(entries, '2026-12-12');
  assert.equal(m30.count, 2);
  assert.equal(m30.profitTotal, 500);
  assert.equal(m30.profitCair, 250);
  assert.ok(m30.avgApr > 100);
  assert.ok(Math.abs(m30.avgAprMonthly - m30.avgApr / 12) < 1e-9);
});

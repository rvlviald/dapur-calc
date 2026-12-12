import {
  parseGroupMessage,
  buildReplyText,
  buildMyLinesOnly,
  formatISODate,
  normalizeDate,
  diffCalendarDays,
  getDayOfWeek,
  isWeekendDate,
  prevBusinessDayISO,
} from './parser.js';
import { optimizeSelection, computeSummary } from './optimizer.js';
import {
  enrichPortoEntry,
  computePortoSummary,
  computeLast30DaysMetrics,
  computeInvestorLedger,
  computeMultiWithdrawalStatus,
  expandWithdrawalOccurrences,
  buildInvestorReport,
} from './porto.js';
import {
  getAprTier,
  mergeMarketSnapshots,
  extractSnapshotsFromOffers,
  parseWhatsAppChatHistory,
  computeMarketTrend,
} from './market.js';

const STORAGE_KEY = 'dapur_calc_state_v2';
const LEGACY_STORAGE_KEY = 'dapur_calc_state_v1';

const PAGE_META = {
  calculator: {
    title: 'Calculator',
    subtitle: 'Scale APR tahunan, rem saldo & balasan grup',
  },
  porto: {
    title: 'Portofolio',
    subtitle: 'Rata-rata interest, trend pasar & kas investor',
  },
  setting: {
    title: 'Setting',
    subtitle: 'Tema, urutan, modul calculator & data offline',
  },
};

const SORT_LABELS = {
  modal_asc: 'Urut: Modal terkecil',
  modal_desc: 'Urut: Modal terbesar',
  apr_desc: 'Urut: APR tertinggi',
  tenor_asc: 'Urut: Tenor terpendek',
};

const MUTATION_LABELS = {
  transfer_profit: 'TF Profit ke Investor',
  topup: 'Top-up Modal (+)',
  withdraw_modal: 'Tarik Modal (-)',
  compound_profit: 'Compounding (Profit → Modal)',
};

const $ = (id) => document.getElementById(id);

function getSystemTodayISO() {
  return formatISODate(normalizeDate(new Date()));
}

function defaultState() {
  return {
    activePage: 'calculator',
    theme: 'dark', // 'dark' | 'light' | 'system'
    portoViewMode: 'card', // 'card' | 'table'
    groupText: '',
    uangGue: '',
    saldoBandar: '',
    saldoBandarManual: false,
    bandarSisa: 0,
    myTag: 'reval',
    todayDate: '',
    unit: 1000,
    mode: 'perDay', // 'perDay' | 'total'
    sortBy: 'modal_asc', // 'modal_asc' | 'modal_desc' | 'apr_desc' | 'tenor_asc'
    minAprEnabled: false,
    minAprValue: 105,
    autoCompoundEnabled: false,
    syncPortoEnabled: false,
    nativeAlarmEnabled: true,
    nativeGroupFilter: 'Dapur Group',
    nativeSenderFilter: 'Liana 54',
    porto: [],
    mutations: [],
    withdrawalPlans: [], // [{ id, targetDate, amount, kind, note, recurrence }]
    marketHistory: [], // [{ date, modal, profit, cairDate, tenor, apr }]
    trendGranularity: 'week', // 'week' | 'day'
    trendMetric: 'avg', // 'avg' | 'max'
    portoSubtab: 'deals', // 'deals' | 'mutations'
    portoFilter: 'all', // 'all' | 'pending' | 'cair'
    reportPeriod: 'month',
    reportCustomStart: '',
    reportCustomEnd: '',
  };
}

function loadState() {
  const base = defaultState();
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    let withdrawalPlans = Array.isArray(parsed.withdrawalPlans) ? parsed.withdrawalPlans : [];
    // Migrate legacy single withdrawalPlan into withdrawalPlans array
    if (withdrawalPlans.length === 0 && parsed.withdrawalPlan && parsed.withdrawalPlan.targetDate) {
      withdrawalPlans = [
        {
          id: `w-${Date.now()}`,
          ...parsed.withdrawalPlan,
          recurrence: { frequency: 'none' },
        },
      ];
    }
    return {
      ...base,
      ...parsed,
      porto: Array.isArray(parsed.porto) ? parsed.porto : [],
      mutations: Array.isArray(parsed.mutations) ? parsed.mutations : [],
      marketHistory: Array.isArray(parsed.marketHistory) ? parsed.marketHistory : [],
      withdrawalPlans,
      portoViewMode: parsed.portoViewMode === 'table' ? 'table' : 'card',
      unit: parsed.unit === 1 ? 1 : 1000,
      minAprValue: Number(parsed.minAprValue) > 0 ? Number(parsed.minAprValue) : 105,
    };
  } catch {
    return base;
  }
}

let state = loadState();
let parsedResult = { today: getSystemTodayISO(), myTag: state.myTag, offers: [] };
let selectedIds = new Set();
let editingPortoId = null;
let editingWithdrawId = null;
let withdrawRecEnd = 'count'; // 'count' | 'until' | 'never'
let withdrawWeekdays = new Set();
let toastTimer = null;
let undoCallback = null;
let deferredInstallPrompt = null;

function syncNativeBridge() {
  if (!window.DapurNative || typeof window.DapurNative.syncConfig !== 'function') return;
  try {
    const hold = computeMultiWithdrawalStatus(
      state.withdrawalPlans,
      state.porto,
      getCurrentCash(),
      getEffectiveToday()
    );
    window.DapurNative.syncConfig(
      JSON.stringify({
        alarmEnabled: state.nativeAlarmEnabled !== false,
        groupFilter: state.nativeGroupFilter ?? 'Dapur Group',
        senderFilter: state.nativeSenderFilter ?? 'Liana 54',
        uangGue: Math.max(0, Number(state.uangGue) || 0),
        saldoBandar: Math.max(0, Number(state.saldoBandar) || 0),
        myTag: state.myTag || 'vivi',
        unit: state.unit,
        minAprEnabled: Boolean(state.minAprEnabled),
        minAprValue: Number(state.minAprValue) || 105,
        holdAmount: hold ? Math.round(hold.holdAmount) : 0,
        holdDeadline: hold ? hold.deadlineDate : '',
      })
    );
  } catch {
    // Ignore bridge errors
  }
}

function pullNativePendingData() {
  if (!window.DapurNative) return;
  try {
    // One-time seed import (used when pushing personal porto & market history via ADB)
    if (typeof window.DapurNative.consumeSeedJson === 'function') {
      const rawSeed = window.DapurNative.consumeSeedJson();
      if (rawSeed && rawSeed.trim()) {
        const seed = JSON.parse(rawSeed);
        if (seed.myTag) state.myTag = seed.myTag;
        if (Array.isArray(seed.porto) && seed.porto.length > 0) {
          const existingKeys = new Set(
            state.porto.map((e) => `${e.investDate}|${e.cairDate}|${e.modal}|${e.profit}`)
          );
          for (const raw of seed.porto) {
            const k = `${raw.investDate}|${raw.cairDate}|${raw.modal}|${raw.profit}`;
            if (!existingKeys.has(k)) {
              state.porto.push(enrichPortoEntry(raw));
              existingKeys.add(k);
            }
          }
        }
        if (Array.isArray(seed.marketHistory) && seed.marketHistory.length > 0) {
          const merged = mergeMarketSnapshots(state.marketHistory, seed.marketHistory);
          state.marketHistory = merged.records;
        }
        saveState();
        renderCalculatorMeta();
        renderPortoBadge();
        showToast(`Data porto (${state.porto.length} dapur) & trend pasar (${state.marketHistory.length} slot) siap!`);
      }
    }
    if (typeof window.DapurNative.consumePendingMarketJson === 'function') {
      const rawMarket = window.DapurNative.consumePendingMarketJson();
      const incoming = JSON.parse(rawMarket || '[]');
      if (Array.isArray(incoming) && incoming.length > 0) {
        const merged = mergeMarketSnapshots(state.marketHistory, incoming);
        if (merged.addedCount > 0) {
          state.marketHistory = merged.records;
          saveState();
        }
      }
    }
    if (typeof window.DapurNative.consumePendingChat === 'function') {
      const pendingChat = window.DapurNative.consumePendingChat();
      if (pendingChat && pendingChat.trim()) {
        state.groupText = pendingChat.trim();
        $('groupInput').value = state.groupText;
        saveState();
        runParseAndOptimize({ autoSelect: true, captureMarket: true });
        switchPage('calculator');
        showToast('Chat dapur dari notifikasi WA otomatis dimuat');
      }
    }
    if (state.activePage === 'setting') renderSettingPage();
    if (state.activePage === 'porto') renderPortoPage();
  } catch {
    // Ignore bridge errors
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
  syncNativeBridge();
}

// ==================== Formatting Helpers ====================
function formatRupiah(rawValue, unit = state.unit) {
  const rp = Math.round((Number(rawValue) || 0) * unit);
  const sign = rp < 0 ? '-' : '';
  return `${sign}Rp ${Math.abs(rp).toLocaleString('id-ID')}`;
}

function formatCompactRp(rawValue, unit = state.unit) {
  const rp = Math.round((Number(rawValue) || 0) * unit);
  const abs = Math.abs(rp);
  const sign = rp < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    const jt = abs / 1_000_000;
    const str = Number.isInteger(jt) ? String(jt) : jt.toFixed(2).replace(/\.?0+$/, '').replace('.', ',');
    return `${sign}Rp ${str} jt`;
  }
  if (abs >= 1_000) {
    return `${sign}Rp ${Math.round(abs / 1_000).toLocaleString('id-ID')} rb`;
  }
  return `${sign}Rp ${abs.toLocaleString('id-ID')}`;
}

function formatPct(val, decimals = 1) {
  return `${(Number(val) || 0).toFixed(decimals).replace('.', ',')}%`;
}

const DAY_NAMES_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function formatShortDM(iso) {
  if (!iso) return '—';
  const [, m, d] = String(iso).split('-');
  return d && m ? `${d}/${m}` : iso;
}

function getDayNameID(iso) {
  if (!iso) return '';
  return DAY_NAMES_ID[getDayOfWeek(iso)] || '';
}

function formatCairCountdown(cairISO, todayISO, isCair) {
  const dayName = getDayNameID(cairISO);
  if (isCair) {
    return `${formatShortDM(cairISO)} (${dayName})`;
  }
  const rem = diffCalendarDays(todayISO, cairISO);
  if (rem === 0) return `Hari ini (${dayName})`;
  if (rem < 0) return `Lewat ${Math.abs(rem)}h (${dayName})`;
  return `${rem}h (${dayName})`;
}

function getEffectiveToday() {
  return state.todayDate || getSystemTodayISO();
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==================== Toast with Undo (Vault Rule 5.5) ====================
function showToast(message, onUndo = null) {
  const el = $('toast');
  const msgEl = $('toastMsg');
  const undoBtn = $('toastUndoBtn');

  msgEl.textContent = message;
  undoCallback = typeof onUndo === 'function' ? onUndo : null;
  undoBtn.hidden = !undoCallback;
  el.hidden = false;

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
    undoCallback = null;
  }, undoCallback ? 5500 : 2800);
}

// ==================== Theme Management ====================
function applyTheme(pref) {
  state.theme = pref || 'dark';
  const eff =
    state.theme === 'system'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark'
      : state.theme;
  document.documentElement.setAttribute('data-theme', eff);

  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeOpt === state.theme);
  });
}

// ==================== Navigation ====================
function switchPage(page) {
  if (!PAGE_META[page]) page = 'calculator';
  state.activePage = page;
  saveState();

  $('pageCalculator').hidden = page !== 'calculator';
  $('pagePorto').hidden = page !== 'porto';
  $('pageSetting').hidden = page !== 'setting';

  const meta = PAGE_META[page];
  $('pageTitle').textContent = meta.title;
  $('pageSubtitle').textContent = meta.subtitle;

  document.querySelectorAll('.bottom-nav-btn').forEach((btn) => {
    const active = btn.dataset.page === page;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const showSticky = page === 'calculator' && parsedResult.offers.length > 0;
  $('stickySummary').hidden = !showSticky;
  document.body.classList.toggle('no-sticky', !showSticky);

  if (page === 'porto') renderPortoPage();
  if (page === 'setting') renderSettingPage();
  if (page === 'calculator') renderCalculatorResults();
}

// ==================== Active Withdrawal & Saldo Bandar Helpers ====================
function getDueAtBandar() {
  const summary = computePortoSummary(state.porto, getEffectiveToday());
  const due = summary.dueOrOverdue || [];
  const dueTotal = due.reduce((acc, e) => acc + e.totalCair, 0);
  const sisa = Math.max(0, Number(state.bandarSisa) || 0);
  return {
    count: due.length,
    dueTotal,
    sisa,
    total: dueTotal + sisa,
    dueIds: due.map((e) => e.id),
  };
}

function syncSaldoBandarFromDue() {
  if (state.saldoBandarManual) return;
  const due = getDueAtBandar();
  const nextVal = due.total > 0 ? String(Math.round(due.total)) : '';
  if (state.saldoBandar !== nextVal) {
    state.saldoBandar = nextVal;
  }
  const input = $('saldoBandar');
  if (input && input.value !== nextVal) {
    input.value = nextVal;
  }
}

function getCurrentCash() {
  const uang = Math.max(0, Number(state.uangGue) || 0);
  const bandar = Math.max(0, Number(state.saldoBandar) || 0);
  return uang + bandar;
}

function getWithdrawalStatus() {
  return computeMultiWithdrawalStatus(
    state.withdrawalPlans,
    state.porto,
    getCurrentCash(),
    getEffectiveToday()
  );
}

// ==================== Calculator Logic ====================
function sortOffers(offers) {
  const list = offers.slice();
  const by = state.sortBy || 'modal_asc';
  list.sort((a, b) => {
    // Available offers first, taken offers below
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (by === 'modal_asc') return a.modal - b.modal || b.apr - a.apr;
    if (by === 'modal_desc') return b.modal - a.modal || b.apr - a.apr;
    if (by === 'apr_desc') return b.apr - a.apr || a.modal - b.modal;
    if (by === 'tenor_asc') return a.tenor - b.tenor || b.apr - a.apr;
    return a.lineIndex - b.lineIndex;
  });
  return list;
}

function runParseAndOptimize({ autoSelect = true, captureMarket = true } = {}) {
  const today = getEffectiveToday();
  parsedResult = parseGroupMessage(state.groupText, {
    today,
    myTag: state.myTag || 'vivi',
  });

  // Auto-capture market snapshots (strictly additive + dedup)
  if (captureMarket && parsedResult.offers.length > 0) {
    const snaps = extractSnapshotsFromOffers(parsedResult.offers, today);
    if (snaps.length > 0) {
      const merged = mergeMarketSnapshots(state.marketHistory, snaps);
      if (merged.addedCount > 0) {
        state.marketHistory = merged.records;
        saveState();
      }
    }
  }

  if (autoSelect) {
    runOptimizer();
  } else {
    // Keep only valid available IDs
    const valid = new Set(parsedResult.offers.filter((o) => o.available).map((o) => o.id));
    selectedIds = new Set([...selectedIds].filter((id) => valid.has(id)));
  }

  renderCalculatorResults();
}

function runOptimizer() {
  const hold = getWithdrawalStatus();
  const res = optimizeSelection(parsedResult.offers, {
    uangGue: Number(state.uangGue) || 0,
    saldoBandar: Number(state.saldoBandar) || 0,
    mode: state.mode,
    minApr: state.minAprEnabled ? state.minAprValue : 0,
    holdAmount: hold ? hold.holdAmount : 0,
    holdDeadline: hold ? hold.deadlineDate : null,
  });
  selectedIds = res.selectedIds;
}

function renderCalculatorMeta() {
  syncSaldoBandarFromDue();
  const tag = (state.myTag || 'reval').trim() || 'reval';
  const todayLabel = state.todayDate ? formatShortDM(state.todayDate) : 'Hari ini';
  $('calcMetaChip').textContent = `${tag} · ${todayLabel}`;

  const unitLabel = state.unit === 1 ? '(×1)' : '(×1.000)';
  ['unitLabel1', 'unitLabel2', 'portoUnitLabel1', 'portoUnitLabel2', 'withdrawUnitLabel', 'mutationUnitLabel'].forEach(
    (id) => {
      const el = $(id);
      if (el) el.textContent = unitLabel;
    }
  );

  $('uangGueFmt').textContent = formatRupiah(state.uangGue);
  $('saldoBandarFmt').textContent = formatRupiah(state.saldoBandar);
  $('totalModalInputFmt').textContent = formatRupiah(getCurrentCash());

  const due = getDueAtBandar();
  const autoHint = $('saldoBandarAutoHint');
  if (autoHint) {
    const parts = [];
    if (due.count > 0) parts.push(`${due.count} jatuh tempo`);
    if (due.sisa > 0) parts.push(`sisa ${formatCompactRp(due.sisa)}`);
    const desc = parts.join(' + ');

    if (due.total > 0 && !state.saldoBandarManual) {
      autoHint.hidden = false;
      autoHint.className = 'field-hint is-green';
      autoHint.textContent = `Otomatis dari ${desc}`;
    } else if (due.total > 0 && state.saldoBandarManual) {
      autoHint.hidden = false;
      autoHint.className = 'field-hint';
      autoHint.innerHTML = `<button type="button" class="chip-btn" id="resetBandarAutoBtn" style="padding:2px 8px;font-size:0.7rem;">Pakai ${escapeHtml(desc)} (${escapeHtml(formatCompactRp(due.total))})</button>`;
      $('resetBandarAutoBtn')?.addEventListener('click', () => {
        state.saldoBandarManual = false;
        syncSaldoBandarFromDue();
        saveState();
        runOptimizer();
        renderCalculatorResults();
      });
    } else {
      autoHint.hidden = true;
    }
  }

  const syncBtn = $('syncFromPortoBtn');
  syncBtn.hidden = !state.syncPortoEnabled;
}

function renderHoldBanner() {
  const banner = $('calcHoldBanner');
  const hold = getWithdrawalStatus();
  if (!hold) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  banner.className = `hold-banner ${hold.shortfall > 0 ? 'is-danger' : hold.holdAmount > 0 ? 'is-warn' : 'is-safe'}`;

  const wkNote = hold.isTargetWeekend
    ? ` (Sabtu/Minggu → deadline cair ${formatShortDM(hold.deadlineDate)})`
    : ` (deadline cair ${formatShortDM(hold.deadlineDate)})`;

  const statusLine =
    hold.shortfall > 0
      ? `Kurang ${formatRupiah(hold.shortfall)} — tahan dana & hindari dapur cair lewat ${formatShortDM(hold.deadlineDate)}.`
      : hold.holdAmount > 0
        ? `Tahan ${formatRupiah(hold.holdAmount)} untuk dapur cair > ${formatShortDM(hold.deadlineDate)}. Dapur cair ≤ ${formatShortDM(hold.deadlineDate)} tetap boleh muter.`
        : `Aman — dapur aktif yang cair ≤ ${formatShortDM(hold.deadlineDate)} (${formatRupiah(hold.incomingBeforeDeadline)}) sudah mencukupi.`;

  banner.innerHTML = `
    <div class="hold-banner-row">
      <div>
        <div class="hold-banner-title">Rem Penarikan: ${escapeHtml(formatRupiah(hold.amount))} · ${escapeHtml(formatShortDM(hold.targetDate))}${escapeHtml(wkNote)}</div>
        <div class="hold-banner-meta">${escapeHtml(statusLine)}</div>
      </div>
      <button class="btn btn-xs" type="button" id="calcEditHoldBtn">Atur</button>
    </div>
  `;

  $('calcEditHoldBtn').addEventListener('click', () => openWithdrawSheet());
}

function renderCalculatorResults() {
  renderCalculatorMeta();
  renderHoldBanner();

  const offers = parsedResult.offers;
  const hasOffers = offers.length > 0;
  $('calcEmptyGuide').hidden = hasOffers;
  $('calcResultsWrap').hidden = !hasOffers;

  const showSticky = state.activePage === 'calculator' && hasOffers;
  $('stickySummary').hidden = !showSticky;
  document.body.classList.toggle('no-sticky', !showSticky);

  if (!hasOffers) return;

  $('activeSortLabel').textContent = SORT_LABELS[state.sortBy] || SORT_LABELS.modal_asc;
  $('modePerDay').classList.toggle('active', state.mode === 'perDay');
  $('modeTotal').classList.toggle('active', state.mode === 'total');

  const hold = getWithdrawalStatus();
  const selectedOffers = offers.filter((o) => selectedIds.has(o.id));
  const summary = computeSummary(selectedOffers, {
    uangGue: Number(state.uangGue) || 0,
    saldoBandar: Number(state.saldoBandar) || 0,
    holdAmount: hold ? hold.holdAmount : 0,
    holdDeadline: hold ? hold.deadlineDate : null,
  });

  // Status banner
  const statusEl = $('statusBanner');
  if (summary.exceedsCapacity) {
    statusEl.hidden = false;
    statusEl.className = 'status-banner is-danger';
    statusEl.textContent = `Modal terpilih (${formatRupiah(summary.totalModal)}) melebihi total modal tersedia (${formatRupiah(summary.capacity)}).`;
  } else if (summary.violatesHold) {
    statusEl.hidden = false;
    statusEl.className = 'status-banner is-warn';
    statusEl.textContent = `Perhatian: pilihan dapur yang cair lewat ${formatShortDM(hold.deadlineDate)} melebihi batas rem sebesar ${formatRupiah(summary.holdBreachAmount)}.`;
  } else if (state.minAprEnabled) {
    statusEl.hidden = false;
    statusEl.className = 'status-banner';
    statusEl.textContent = `Filter Auto-pilih aktif: lewati dapur di bawah ${state.minAprValue}%/thn.`;
  } else {
    statusEl.hidden = true;
  }

  // Counts & budget pill
  const availCount = offers.filter((o) => o.available).length;
  $('offersCount').textContent = `${selectedOffers.length}/${availCount}`;
  const sisaBudget = summary.capacity - summary.totalModal;
  const budgetPill = $('offersBudgetBadge');
  budgetPill.textContent = `Sisa: ${formatCompactRp(sisaBudget)}`;
  budgetPill.classList.toggle('is-over', sisaBudget < 0);

  // Render sorted offer cards
  const sorted = sortOffers(offers);
  const listEl = $('offersList');
  listEl.innerHTML = sorted
    .map((o) => {
      const isSelected = selectedIds.has(o.id);
      const { tier } = getAprTier(o.apr);
      const pastDeadline = hold && hold.holdAmount > 0 && o.effectiveCairDate > hold.deadlineDate;
      const belowMinApr = state.minAprEnabled && o.apr < state.minAprValue;

      const tags = [];
      if (o.isMine) tags.push(`<span class="tag tag-green">Sudah atas nama ${escapeHtml(o.takenBy)}</span>`);
      else if (o.takenBy) tags.push(`<span class="tag">Diambil ${escapeHtml(o.takenBy)}</span>`);
      if (o.isWeird) tags.push(`<span class="tag tag-warn">Angka aneh</span>`);
      if (o.isEstimated) tags.push(`<span class="tag">Est. cair</span>`);
      if (o.isWeekendCair) tags.push(`<span class="tag tag-warn">Cair Sab/Min → ${formatShortDM(o.effectiveCairDate)}</span>`);
      if (pastDeadline && o.available) tags.push(`<span class="tag tag-danger">Lewat tgl tarik</span>`);
      if (belowMinApr && o.available) tags.push(`<span class="tag">&lt; Min APR</span>`);

      return `
        <div
          class="offer-card tier-${tier} ${isSelected ? 'is-selected' : ''} ${!o.available ? 'is-taken' : ''} ${o.isWeird ? 'is-weird' : ''}"
          data-offer-id="${escapeHtml(o.id)}"
          role="checkbox"
          aria-checked="${isSelected}"
          tabindex="${o.available ? '0' : '-1'}"
        >
          <span class="offer-check" aria-hidden="true">${isSelected ? '✓' : ''}</span>
          <div class="offer-main">
            <div class="offer-top">
              <span class="offer-modal wm-num">${escapeHtml(formatRupiah(o.modal))}</span>
              <span class="offer-profit wm-num">+${escapeHtml(formatCompactRp(o.profit))}</span>
            </div>
            <div class="offer-meta wm-num">
              <span>Cair ${escapeHtml(o.cairShort)} · ${o.tenor} hr · ${escapeHtml(formatCompactRp(o.profitPerDay))}/hr</span>
              ${tags.join('')}
            </div>
          </div>
          <div class="offer-right">
            <span class="apr-badge tier-${tier} wm-num">${escapeHtml(formatPct(o.apr))}/thn</span>
            <span class="offer-right-sub wm-num">${escapeHtml(formatPct(o.apr / 12))}/bln</span>
          </div>
        </div>
      `;
    })
    .join('');

  // Reply preview
  const selectedLineIndices = new Set(selectedOffers.map((o) => o.lineIndex));
  const replyText = buildReplyText(state.groupText, selectedLineIndices, state.myTag || 'vivi');
  $('replyPreview').textContent = replyText || 'Belum ada dapur terpilih.';

  // Sticky summary
  const topupEl = $('summaryTopup');
  const copyTopupBtn = $('copyTopupBtn');
  if (summary.topup > 0) {
    topupEl.textContent = formatRupiah(summary.topup);
    topupEl.classList.remove('is-zero');
    copyTopupBtn.hidden = false;
  } else {
    topupEl.textContent = 'Tidak perlu topup';
    topupEl.classList.add('is-zero');
    copyTopupBtn.hidden = true;
  }

  $('summaryModal').textContent = formatCompactRp(summary.totalModal);
  $('summaryAvgApr').textContent = summary.avgApr > 0 ? `${formatPct(summary.avgApr)}/thn` : '—';
  $('summaryProfitTotal').textContent = formatCompactRp(summary.totalProfit);
  const sisaEl = $('summarySisa');
  sisaEl.textContent = formatCompactRp(summary.sisaUang);
  sisaEl.classList.toggle('is-danger', summary.sisaUang < 0);
}

// ==================== Portofolio Rendering ====================
function renderPortoBadge() {
  const summary = computePortoSummary(state.porto, getEffectiveToday());
  const badge = $('portoNavBadge');
  const count = summary.activeCount;
  badge.textContent = String(count);
  badge.hidden = count === 0;
}

function renderNeedsAttention(summary, ledger) {
  const block = $('needsAttentionBlock');
  const listEl = $('attentionList');
  const items = [];

  // 0. Remaining bandar cash (sisa setelah dipakai muter dapur baru)
  const sisaBandar = Math.max(0, Number(state.bandarSisa) || 0);
  if (sisaBandar > 0) {
    items.push(`
      <div class="attention-item">
        <div class="attention-item-text">
          <div class="attention-item-title wm-num">Sisa di bandar: ${escapeHtml(formatRupiah(sisaBandar))}</div>
          <div class="attention-item-sub">Konfirmasi jika bandar sudah TF sisa ini ke saldo rekening lu.</div>
        </div>
        <button class="btn btn-xs btn-green-soft" type="button" id="confirmBandarSisaBtn">Masuk Saldo Gua</button>
      </div>
    `);
  }

  // 1. Overdue / due today deals
  for (const e of summary.dueOrOverdue) {
    items.push(`
      <div class="attention-item">
        <div class="attention-item-text">
          <div class="attention-item-title wm-num">Jatuh tempo ${escapeHtml(formatShortDM(e.cairDate))} · ${escapeHtml(formatRupiah(e.totalCair))}</div>
          <div class="attention-item-sub wm-num">Modal ${escapeHtml(formatCompactRp(e.modal))} + profit ${escapeHtml(formatCompactRp(e.profit))}${e.note ? ` · ${escapeHtml(e.note)}` : ''}</div>
        </div>
        <button class="btn btn-xs btn-green-soft" type="button" data-confirm-cair="${escapeHtml(e.id)}">Konfirmasi Cair</button>
      </div>
    `);
  }

  // 2. Unpaid realized profit ready to transfer
  if (ledger.profitUnpaid > 0) {
    items.push(`
      <div class="attention-item">
        <div class="attention-item-text">
          <div class="attention-item-title wm-num">Profit cair belum di-TF: ${escapeHtml(formatRupiah(ledger.profitUnpaid))}</div>
          <div class="attention-item-sub">Tandai sudah TF ke investor atau pindahkan ke modal (compounding).</div>
        </div>
        <button class="btn btn-xs btn-primary" type="button" id="quickTfProfitBtn">Catat TF</button>
      </div>
    `);
  }

  // 3. Active withdrawal plan — only surface in Perlu Konfirmasi when urgent (shortfall or within 2 days)
  const hold = getWithdrawalStatus();
  const planBtn = $('openWithdrawPlanBtn');
  if (planBtn) {
    const cnt = (state.withdrawalPlans || []).length;
    planBtn.textContent = cnt > 0 ? `Rencana Tarik Dana (${cnt})` : 'Rencana Tarik Dana';
  }
  if (hold && (hold.shortfall > 0 || hold.daysLeft <= 2)) {
    const statusTxt =
      hold.shortfall > 0
        ? `Kurang ${formatRupiah(hold.shortfall)} · deadline ${formatShortDM(hold.deadlineDate)}`
        : hold.daysLeft <= 0
          ? `Hari ini jadwal tarik · deadline ${formatShortDM(hold.deadlineDate)}`
          : `Tinggal ${hold.daysLeft}h lagi · deadline ${formatShortDM(hold.deadlineDate)}`;
    items.push(`
      <div class="attention-item">
        <div class="attention-item-text">
          <div class="attention-item-title wm-num">Rencana Tarik ${escapeHtml(formatShortDM(hold.targetDate))}: ${escapeHtml(formatRupiah(hold.amount))}</div>
          <div class="attention-item-sub wm-num">${escapeHtml(statusTxt)}</div>
        </div>
        <button class="btn btn-xs" type="button" id="quickEditHoldBtn">Atur</button>
      </div>
    `);
  }

  if (items.length === 0) {
    block.hidden = true;
    return;
  }

  block.hidden = false;
  $('attentionCountBadge').textContent = String(items.length);
  listEl.innerHTML = items.join('');

  const sisaBtn = $('confirmBandarSisaBtn');
  if (sisaBtn) {
    sisaBtn.addEventListener('click', confirmBandarSisaToSaldo);
  }
  listEl.querySelectorAll('[data-confirm-cair]').forEach((btn) => {
    btn.addEventListener('click', () => togglePortoCair(btn.dataset.confirmCair));
  });
  const tfBtn = $('quickTfProfitBtn');
  if (tfBtn) {
    tfBtn.addEventListener('click', () =>
      openMutationSheet('transfer_profit', ledger.profitUnpaid)
    );
  }
  const holdBtn = $('quickEditHoldBtn');
  if (holdBtn) {
    holdBtn.addEventListener('click', () => openWithdrawSheet());
  }
}

function renderTrendChart() {
  const wrap = $('trendChartWrap');
  const summaryLine = $('trendSummaryLine');
  const gran = state.trendGranularity || 'week';
  const metric = state.trendMetric === 'max' ? 'max' : 'avg';

  $('trendAvgBtn')?.classList.toggle('active', metric === 'avg');
  $('trendMaxBtn')?.classList.toggle('active', metric === 'max');
  $('trendWeekBtn').classList.toggle('active', gran === 'week');
  $('trendDayBtn').classList.toggle('active', gran === 'day');

  const trend = computeMarketTrend(state.marketHistory, gran);
  if (trend.series.length < 2) {
    summaryLine.textContent =
      trend.totalRecords > 0
        ? `${trend.totalRecords} slot terekam · butuh minimal 2 ${gran === 'week' ? 'minggu' : 'hari'} untuk grafik trend.`
        : 'Belum ada data pasar. Tempel chat grup di Calculator atau import WA (.txt) di Setting.';
    wrap.innerHTML = `<div class="trend-empty">Tempel chat harian atau import history WhatsApp (.txt) di <b>Setting</b> untuk melihat grafik trend APR pasar.</div>`;
    return;
  }

  // Keep last 12 buckets for readability
  const pts = trend.series.slice(-12);
  const valOf = (p) => (metric === 'max' ? p.maxApr : p.avgApr);
  const latestVal = valOf(pts[pts.length - 1]);
  const prevVal = valOf(pts[pts.length - 2]);
  const delta = Math.round((latestVal - prevVal) * 10) / 10;
  const arrow = delta > 0.5 ? '↑' : delta < -0.5 ? '↓' : '→';
  const sign = delta > 0 ? '+' : '';
  const unitName = gran === 'week' ? 'minggu lalu' : 'hari lalu';
  const metricLabel = metric === 'max' ? 'Tertinggi' : 'Rata-rata';

  summaryLine.innerHTML = `${metricLabel} terbaru <b>${escapeHtml(formatPct(latestVal))}/thn</b> (${arrow} ${sign}${escapeHtml(formatPct(delta))} vs ${unitName} · ${trend.totalRecords} slot)`;

  const W = 520;
  const H = 165;
  const padL = 44;
  const padR = 18;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = pts.map(valOf);
  const minVal = Math.max(60, Math.floor((Math.min(...vals) - 10) / 10) * 10);
  const maxVal = Math.ceil((Math.max(...vals) + 10) / 10) * 10;
  const span = Math.max(20, maxVal - minVal);

  const xAt = (i) => padL + (i / (pts.length - 1)) * plotW;
  const yAt = (v) => padT + plotH - ((v - minVal) / span) * plotH;

  // Hairline grid (3 levels)
  const ticks = [minVal, Math.round((minVal + maxVal) / 2), maxVal];
  const gridSvg = ticks
    .map((t) => {
      const y = yAt(t).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--wm-border)" stroke-width="1" />
        <text x="${padL - 6}" y="${Number(y) + 3.5}" text-anchor="end" fill="var(--wm-muted)" font-size="10" font-family="Roboto Mono, monospace">${t}%</text>
      `;
    })
    .join('');

  // Benchmark 105% dashed line if within range
  let benchSvg = '';
  if (105 > minVal && 105 < maxVal) {
    const by = yAt(105).toFixed(1);
    benchSvg = `<line x1="${padL}" y1="${by}" x2="${W - padR}" y2="${by}" stroke="var(--wm-warning)" stroke-width="1" stroke-dasharray="3 3" opacity="0.6" />`;
  }

  // Linear polyline (Vault doctrine: linear lines, never monotone)
  const polyPoints = pts.map((p, i) => `${xAt(i).toFixed(1)},${yAt(valOf(p)).toFixed(1)}`).join(' ');

  // Dots + x-axis labels
  const labelStep = pts.length > 7 ? 2 : 1;
  const dotsSvg = pts
    .map((p, i) => {
      const v = valOf(p);
      const x = xAt(i).toFixed(1);
      const y = yAt(v).toFixed(1);
      const isLast = i === pts.length - 1;
      const showLabel = i % labelStep === 0 || isLast;
      return `
        <circle cx="${x}" cy="${y}" r="${isLast ? 4.5 : 2.8}" fill="${isLast ? 'var(--wm-accent)' : 'var(--wm-text-secondary)'}" />
        ${
          isLast
            ? `<text x="${x}" y="${Number(y) - 8}" text-anchor="end" fill="var(--wm-text)" font-size="10.5" font-weight="600" font-family="Roboto Mono, monospace">${v.toFixed(1)}%</text>`
            : ''
        }
        ${
          showLabel
            ? `<text x="${x}" y="${H - 8}" text-anchor="middle" fill="var(--wm-muted)" font-size="9.5" font-family="Roboto Mono, monospace">${escapeHtml(p.label)}</text>`
            : ''
        }
      `;
    })
    .join('');

  wrap.innerHTML = `
    <svg class="trend-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Grafik trend ${metricLabel.toLowerCase()} APR pasar">
      ${gridSvg}
      ${benchSvg}
      <polyline fill="none" stroke="var(--wm-text-secondary)" stroke-width="1.8" points="${polyPoints}" />
      ${dotsSvg}
    </svg>
  `;
}

function renderPortoPage() {
  const today = getEffectiveToday();
  const summary = computePortoSummary(state.porto, today);
  const ledger = computeInvestorLedger(state.porto, state.mutations);

  renderPortoBadge();
  renderNeedsAttention(summary, ledger);

  // Card 1: Headline FigureStrip
  $('portoAvgApr').textContent = summary.totalCount > 0 ? `${formatPct(summary.avgApr)}/thn` : '—';
  $('portoAvgAprSub').textContent =
    summary.totalCount > 0
      ? `${formatPct(summary.avgAprMonthly)}/bln · Aktif ${summary.activeCount > 0 ? formatPct(summary.activeAvgApr) : '—'}`
      : 'Belum ada data investasi';
  $('portoTotalProfit').textContent = formatCompactRp(summary.totalProfit);
  $('portoAvgTenor').textContent =
    summary.totalCount > 0
      ? `±${summary.avgTenor.toFixed(1).replace('.', ',')} hr · ${summary.totalCount} dapur`
      : 'Tenor rata-rata —';

  $('ledgerNetModal').textContent = formatRupiah(ledger.netModalInvestor);
  $('ledgerModalSub').textContent =
    ledger.netModalInvestor > 0
      ? `Est. kas bebas: ${formatCompactRp(ledger.estimatedCashOnHand)}`
      : 'Catat top-up modal di Mutasi';

  const unpaidEl = $('ledgerProfitUnpaid');
  unpaidEl.textContent = formatRupiah(Math.max(0, ledger.profitUnpaid));
  unpaidEl.classList.toggle('is-warn', ledger.profitUnpaid > 0);
  $('ledgerProfitPaidSub').textContent = `Sudah di-TF: ${formatCompactRp(ledger.profitTransferred)}`;

  // Card 2: Posisi Dana
  $('portoActiveCount').textContent = String(summary.activeCount);
  $('portoActiveModal').textContent = formatRupiah(summary.activeModal);
  $('portoActiveProfit').textContent = formatCompactRp(summary.activeProfit);
  $('portoNearestCair').textContent = summary.nearestCair
    ? `Cair terdekat: ${formatShortDM(summary.nearestCair.date)} (${formatCompactRp(summary.nearestCair.totalCair)})`
    : 'Cair terdekat: —';

  $('portoCairCount').textContent = String(summary.cairCount);
  $('portoCairModal').textContent = formatRupiah(summary.cairModal);
  $('portoCairProfit').textContent = formatCompactRp(summary.cairProfit);
  $('portoCairTotal').textContent = formatCompactRp(summary.cairTotal);

  // Card 2B: 1 Bulan Terakhir (30 hari)
  const m30 = computeLast30DaysMetrics(state.porto, today);
  $('porto30dRange').textContent = `${formatShortDM(m30.startISO)} – ${formatShortDM(m30.endISO)}`;
  $('porto30dApr').textContent = m30.count > 0 ? `${formatPct(m30.avgApr)}/thn` : '—';
  $('porto30dAprMonthly').textContent = m30.count > 0 ? `${formatPct(m30.avgAprMonthly)}/bln` : '—/bln';
  $('porto30dProfit').textContent = formatCompactRp(m30.profitTotal);
  $('porto30dCount').textContent = `${m30.count} dapur`;
  $('porto30dPerMonth').textContent = formatCompactRp(m30.profitPerMonth);
  $('porto30dCairSub').textContent = `Cair: ${formatCompactRp(m30.profitCair)}`;

  // Card 3: Trend Chart
  renderTrendChart();

  // Subtab switch (Deals vs Mutations)
  const isDeals = state.portoSubtab !== 'mutations';
  $('portoTabDeals').classList.toggle('active', isDeals);
  $('portoTabMutations').classList.toggle('active', !isDeals);
  $('portoDealFilters').hidden = !isDeals;
  $('portoList').hidden = !isDeals;
  $('mutationsList').hidden = isDeals;

  if (isDeals) {
    renderPortoDealsList();
  } else {
    renderMutationsList();
  }
}

function renderPortoDealsList() {
  const listEl = $('portoList');
  const filter = state.portoFilter || 'all';

  document.querySelectorAll('#portoDealFilters .filter-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === filter);
  });

  const enriched = state.porto
    .map(enrichPortoEntry)
    .filter((e) => {
      if (filter === 'pending') return !e.isCair;
      if (filter === 'cair') return e.isCair;
      return true;
    })
    .sort((a, b) => {
      if (a.isCair !== b.isCair) return a.isCair ? 1 : -1;
      return a.isCair
        ? b.cairDate.localeCompare(a.cairDate)
        : a.cairDate.localeCompare(b.cairDate);
    });

  if (enriched.length === 0) {
    listEl.innerHTML = `<div class="empty-state">Belum ada catatan dapur${filter !== 'all' ? ' untuk filter ini' : ''}. Tambah dari Calculator atau klik "+ Dapur Manual".</div>`;
    return;
  }

  const today = getEffectiveToday();
  if (state.portoViewMode === 'table') {
    listEl.innerHTML = `
      <div class="porto-table-wrap">
        <table class="porto-table">
          <thead>
            <tr>
              <th>Masuk</th>
              <th>Cair</th>
              <th class="num-col">Modal</th>
              <th class="num-col">Profit</th>
              <th class="num-col">APR / Bln</th>
              <th>Status</th>
              <th>Aksi</th>
            </tr>
          </thead>
          <tbody>
            ${enriched
              .map((e) => {
                const { tier } = getAprTier(e.apr);
                const isDue = !e.isCair && e.cairDate <= today;
                const countdown = formatCairCountdown(e.cairDate, today, e.isCair);
                const cairCell = e.isCair
                  ? escapeHtml(countdown)
                  : `${escapeHtml(formatShortDM(e.cairDate))} · <b>${escapeHtml(countdown)}</b>`;
                return `
                  <tr class="${e.isCair ? 'is-cair' : ''}">
                    <td class="wm-num" style="color:var(--wm-muted)">${escapeHtml(formatShortDM(e.investDate))}</td>
                    <td class="wm-num">${cairCell}</td>
                    <td class="wm-num num-col">${escapeHtml(formatCompactRp(e.modal))}</td>
                    <td class="wm-num num-col is-green">+${escapeHtml(formatCompactRp(e.profit))}</td>
                    <td class="wm-num num-col">
                      <span class="apr-badge tier-${tier}" style="font-size:0.74rem;padding:2px 6px;">${escapeHtml(formatPct(e.apr))}</span>
                      <span style="color:var(--wm-muted);font-size:0.7rem;">${escapeHtml(formatPct(e.aprMonthly))}/b</span>
                    </td>
                    <td>${e.isCair ? '<span class="tag tag-green">Cair</span>' : isDue ? '<span class="tag tag-warn">Tempo</span>' : '<span class="tag">Aktif</span>'}</td>
                    <td>
                      <div class="btn-row" style="gap:4px;">
                        <button class="btn btn-xs ${e.isCair ? '' : 'btn-green-soft'}" type="button" data-toggle-cair="${escapeHtml(e.id)}">${e.isCair ? 'Batal' : 'Cair'}</button>
                        <button class="btn btn-xs" type="button" data-edit-porto="${escapeHtml(e.id)}">Edit</button>
                        <button class="btn btn-xs btn-danger-outline" type="button" data-del-porto="${escapeHtml(e.id)}">×</button>
                      </div>
                    </td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  } else {
    listEl.innerHTML = enriched
      .map((e) => {
        const { tier } = getAprTier(e.apr);
        const isDue = !e.isCair && e.cairDate <= today;
        const countdown = formatCairCountdown(e.cairDate, today, e.isCair);
        const dateLine = e.isCair
          ? `Masuk ${formatShortDM(e.investDate)} → Cair ${countdown} (${e.tenor} hr)`
          : `Masuk ${formatShortDM(e.investDate)} · Cair ${formatShortDM(e.cairDate)} · ${countdown}`;
        return `
          <article class="porto-item tier-${tier} ${e.isCair ? 'is-cair' : ''}">
            <div class="porto-item-top">
              <div>
                <div class="offer-top">
                  <span class="offer-modal wm-num">${escapeHtml(formatRupiah(e.modal))}</span>
                  <span class="offer-profit wm-num">+${escapeHtml(formatCompactRp(e.profit))}</span>
                </div>
                <div class="offer-meta wm-num">
                  <span>${escapeHtml(dateLine)}</span>
                  <span>Total ${escapeHtml(formatCompactRp(e.totalCair))}</span>
                  ${e.isCair ? '<span class="tag tag-green">Cair</span>' : isDue ? '<span class="tag tag-warn">Jatuh tempo</span>' : '<span class="tag">Aktif</span>'}
                  ${e.isWeekendCair && !e.isCair ? `<span class="tag tag-warn">Sab/Min</span>` : ''}
                  ${e.note ? `<span class="tag">${escapeHtml(e.note)}</span>` : ''}
                </div>
              </div>
              <div class="offer-right">
                <span class="apr-badge tier-${tier} wm-num">${escapeHtml(formatPct(e.apr))}/thn</span>
                <span class="offer-right-sub wm-num">${escapeHtml(formatPct(e.aprMonthly))}/bln</span>
              </div>
            </div>
            <div class="porto-item-actions">
              <button class="btn btn-xs ${e.isCair ? '' : 'btn-green-soft'}" type="button" data-toggle-cair="${escapeHtml(e.id)}">
                ${e.isCair ? 'Tandai Belum Cair' : 'Konfirmasi Cair'}
              </button>
              <button class="btn btn-xs" type="button" data-edit-porto="${escapeHtml(e.id)}">Edit</button>
              <button class="btn btn-xs btn-danger-outline" type="button" data-del-porto="${escapeHtml(e.id)}">Hapus</button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  listEl.querySelectorAll('[data-toggle-cair]').forEach((b) =>
    b.addEventListener('click', () => togglePortoCair(b.dataset.toggleCair))
  );
  listEl.querySelectorAll('[data-edit-porto]').forEach((b) =>
    b.addEventListener('click', () => startEditPorto(b.dataset.editPorto))
  );
  listEl.querySelectorAll('[data-del-porto]').forEach((b) =>
    b.addEventListener('click', () => deletePortoEntry(b.dataset.delPorto))
  );
}

function renderMutationsList() {
  const listEl = $('mutationsList');
  const sorted = state.mutations
    .slice()
    .sort((a, b) => b.date.localeCompare(a.date));

  if (sorted.length === 0) {
    listEl.innerHTML = `<div class="empty-state">Belum ada catatan mutasi investor. Klik "Catat Mutasi / TF" untuk mencatat top-up modal, tarik modal, atau TF profit.</div>`;
    return;
  }

  listEl.innerHTML = sorted
    .map((m) => {
      const isPositive = m.type === 'topup' || m.type === 'compound_profit';
      return `
        <article class="porto-item">
          <div class="porto-item-top">
            <div>
              <div class="offer-top">
                <span class="offer-modal wm-num ${isPositive ? 'is-green' : ''}">${isPositive ? '+' : '-'}${escapeHtml(formatRupiah(m.amount))}</span>
              </div>
              <div class="offer-meta wm-num">
                <span>${escapeHtml(formatShortDM(m.date))}</span>
                <span class="tag">${escapeHtml(MUTATION_LABELS[m.type] || m.type)}</span>
                ${m.note ? `<span class="tag">${escapeHtml(m.note)}</span>` : ''}
              </div>
            </div>
            <button class="btn btn-xs btn-danger-outline" type="button" data-del-mut="${escapeHtml(m.id)}">Hapus</button>
          </div>
        </article>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-del-mut]').forEach((b) =>
    b.addEventListener('click', () => deleteMutation(b.dataset.delMut))
  );
}

// ==================== Porto & Mutation Actions ====================
function confirmBandarSisaToSaldo() {
  const sisa = Math.max(0, Number(state.bandarSisa) || 0);
  if (sisa <= 0) return;
  const prevUang = state.uangGue;
  const prevSisa = state.bandarSisa;

  const nextUang = Math.max(0, Number(state.uangGue) || 0) + sisa;
  state.uangGue = String(Math.round(nextUang));
  state.bandarSisa = 0;
  $('uangGue').value = state.uangGue;
  syncSaldoBandarFromDue();
  saveState();
  renderPortoPage();
  renderCalculatorMeta();
  showToast(`${formatRupiah(sisa)} masuk ke saldo rekening`, () => {
    state.uangGue = prevUang;
    state.bandarSisa = prevSisa;
    $('uangGue').value = prevUang;
    syncSaldoBandarFromDue();
    saveState();
    renderPortoPage();
    renderCalculatorMeta();
  });
}

function togglePortoCair(id) {
  const idx = state.porto.findIndex((e) => e.id === id);
  if (idx === -1) return;
  const prev = { ...state.porto[idx] };
  const prevMut = state.mutations.slice();
  const prevUang = state.uangGue;
  const nextCair = !prev.isCair;
  state.porto[idx].isCair = nextCair;

  const enriched = enrichPortoEntry(prev);
  const autoMutId = `mc-${id}`;
  let autoCompounded = false;
  if (nextCair) {
    // Confirmed cair directly -> cash enters user's rekening balance
    const nextUang = Math.max(0, Number(state.uangGue) || 0) + enriched.totalCair;
    state.uangGue = String(Math.round(nextUang));
    $('uangGue').value = state.uangGue;

    if (state.autoCompoundEnabled && prev.profit > 0) {
      if (!state.mutations.some((m) => m.id === autoMutId)) {
        state.mutations.push({
          id: autoMutId,
          type: 'compound_profit',
          date: prev.cairDate || getEffectiveToday(),
          amount: prev.profit,
          note: `Auto-compound dapur ${formatShortDM(prev.cairDate)}`,
        });
        autoCompounded = true;
      }
    }
  } else {
    const nextUang = Math.max(0, (Number(state.uangGue) || 0) - enriched.totalCair);
    state.uangGue = nextUang > 0 ? String(Math.round(nextUang)) : '';
    $('uangGue').value = state.uangGue;
    state.mutations = state.mutations.filter((m) => m.id !== autoMutId);
  }

  syncSaldoBandarFromDue();
  saveState();
  renderPortoPage();
  renderCalculatorMeta();
  const msg = nextCair
    ? autoCompounded
      ? `Cair ${formatCompactRp(enriched.totalCair)} masuk saldo & profit otomatis compounding`
      : `Cair ${formatCompactRp(enriched.totalCair)} masuk ke saldo rekening`
    : 'Status cair dibatalkan';
  showToast(msg, () => {
    const i = state.porto.findIndex((e) => e.id === id);
    if (i !== -1) state.porto[i] = prev;
    state.mutations = prevMut;
    state.uangGue = prevUang;
    $('uangGue').value = prevUang;
    syncSaldoBandarFromDue();
    saveState();
    renderPortoPage();
    renderCalculatorMeta();
  });
}

function deletePortoEntry(id) {
  const idx = state.porto.findIndex((e) => e.id === id);
  if (idx === -1) return;
  const removed = state.porto[idx];
  state.porto.splice(idx, 1);
  saveState();
  renderPortoPage();
  showToast('Catatan dapur dihapus', () => {
    state.porto.splice(idx, 0, removed);
    saveState();
    renderPortoPage();
  });
}

function deleteMutation(id) {
  const idx = state.mutations.findIndex((m) => m.id === id);
  if (idx === -1) return;
  const removed = state.mutations[idx];
  state.mutations.splice(idx, 1);
  saveState();
  renderPortoPage();
  showToast('Mutasi investor dihapus', () => {
    state.mutations.splice(idx, 0, removed);
    saveState();
    renderPortoPage();
  });
}

function startEditPorto(id) {
  const raw = state.porto.find((e) => e.id === id);
  if (!raw) return;
  editingPortoId = id;
  $('manualPortoSection').hidden = false;
  $('porto-form-heading').textContent = 'Edit Dapur';
  $('portoSubmitBtn').textContent = 'Simpan Perubahan';
  $('portoInvestDate').value = raw.investDate;
  $('portoCairDate').value = raw.cairDate;
  $('portoModal').value = raw.modal;
  $('portoProfit').value = raw.profit;
  $('portoNote').value = raw.note || '';
  $('portoIsCair').checked = Boolean(raw.isCair);
  updateManualPortoPreview();
  $('manualPortoSection').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function resetManualPortoForm() {
  editingPortoId = null;
  $('porto-form-heading').textContent = 'Catat Dapur Manual';
  $('portoSubmitBtn').textContent = 'Simpan ke Portofolio';
  const today = getEffectiveToday();
  $('portoInvestDate').value = today;
  $('portoCairDate').value = today;
  $('portoModal').value = '';
  $('portoProfit').value = '';
  $('portoNote').value = '';
  $('portoIsCair').checked = false;
  updateManualPortoPreview();
}

function updateManualPortoPreview() {
  const modal = Number($('portoModal').value) || 0;
  const profit = Number($('portoProfit').value) || 0;
  $('portoModalFmt').textContent = formatRupiah(modal);
  $('portoProfitFmt').textContent = formatRupiah(profit);

  const e = enrichPortoEntry({
    investDate: $('portoInvestDate').value || getEffectiveToday(),
    cairDate: $('portoCairDate').value || getEffectiveToday(),
    modal,
    profit,
  });
  const wk = e.isWeekendCair ? ' · ⚠ Sab/Min' : '';
  $('portoLivePreview').innerHTML = `Tenor: <b>${e.tenor} hr</b> · APR: <b>${escapeHtml(formatPct(e.apr))}/thn</b> · Profit/hr: <b>${escapeHtml(formatCompactRp(e.profitPerDay))}</b>${wk}`;
}

function saveSelectedOffersToPorto() {
  const chosen = parsedResult.offers.filter((o) => selectedIds.has(o.id));
  if (chosen.length === 0) {
    showToast('Pilih minimal 1 dapur dulu');
    return;
  }

  // Snapshot previous state for 1-click Undo
  const prevPorto = state.porto.map((e) => ({ ...e }));
  const prevMut = state.mutations.slice();
  const prevUang = state.uangGue;
  const prevBandar = state.saldoBandar;
  const prevBandarManual = state.saldoBandarManual;
  const prevBandarSisa = state.bandarSisa;

  const today = getEffectiveToday();
  const newModalTotal = chosen.reduce((acc, o) => acc + o.modal, 0);

  // Settle any due/unwithdrawn deals at bandar + existing bandarSisa
  const due = getDueAtBandar();
  const bandarAvail = state.saldoBandarManual
    ? Math.max(0, Number(state.saldoBandar) || 0)
    : due.total;

  // Auto-mark all due deals as Cair so their "Konfirmasi Cair" alerts disappear
  const dueIdSet = new Set(due.dueIds);
  for (let i = 0; i < state.porto.length; i += 1) {
    if (dueIdSet.has(state.porto[i].id)) {
      state.porto[i].isCair = true;
      if (state.autoCompoundEnabled && state.porto[i].profit > 0) {
        const autoMutId = `mc-${state.porto[i].id}`;
        if (!state.mutations.some((m) => m.id === autoMutId)) {
          state.mutations.push({
            id: autoMutId,
            type: 'compound_profit',
            date: state.porto[i].cairDate || today,
            amount: state.porto[i].profit,
            note: `Auto-compound dapur ${formatShortDM(state.porto[i].cairDate)}`,
          });
        }
      }
    }
  }

  // Compute remaining bandar cash or topup deducted from uangGue
  if (bandarAvail > newModalTotal) {
    state.bandarSisa = Math.round(bandarAvail - newModalTotal);
  } else {
    state.bandarSisa = 0;
    const topupNeeded = newModalTotal - bandarAvail;
    if (topupNeeded > 0) {
      const nextUang = Math.max(0, (Number(state.uangGue) || 0) - topupNeeded);
      state.uangGue = nextUang > 0 ? String(Math.round(nextUang)) : '';
      $('uangGue').value = state.uangGue;
    }
  }
  state.saldoBandarManual = false;

  const added = chosen.map((o) =>
    enrichPortoEntry({
      investDate: today,
      cairDate: o.cairDate,
      modal: o.modal,
      profit: o.profit,
      isCair: false,
      note: '',
    })
  );
  state.porto.push(...added);
  syncSaldoBandarFromDue();
  saveState();
  renderPortoBadge();
  renderCalculatorResults();

  const sisaMsg =
    state.bandarSisa > 0
      ? ` · Sisa di bandar ${formatCompactRp(state.bandarSisa)} (konfirmasi di Porto)`
      : '';
  showToast(`${added.length} dapur masuk Porto${sisaMsg}`, () => {
    state.porto = prevPorto;
    state.mutations = prevMut;
    state.uangGue = prevUang;
    state.saldoBandar = prevBandar;
    state.saldoBandarManual = prevBandarManual;
    state.bandarSisa = prevBandarSisa;
    $('uangGue').value = prevUang;
    $('saldoBandar').value = prevBandar;
    saveState();
    renderPortoBadge();
    renderCalculatorResults();
    if (state.activePage === 'porto') renderPortoPage();
  });
}

// ==================== Sheets: Report, Withdrawal Plan, Mutation ====================
function openSheet(id) {
  $(id).hidden = false;
}

function closeSheet(id) {
  $(id).hidden = true;
}

function renderReportPreview() {
  const text = buildInvestorReport({
    entries: state.porto,
    mutations: state.mutations,
    period: state.reportPeriod,
    customStart: state.reportCustomStart,
    customEnd: state.reportCustomEnd,
    unit: state.unit,
    today: getEffectiveToday(),
  });
  $('reportPreview').textContent = text;
}

function openReportSheet() {
  document.querySelectorAll('#reportPeriodPills .filter-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.period === state.reportPeriod);
  });
  $('reportCustomRange').hidden = state.reportPeriod !== 'custom';
  $('reportStart').value = state.reportCustomStart || getEffectiveToday();
  $('reportEnd').value = state.reportCustomEnd || getEffectiveToday();
  renderReportPreview();
  openSheet('reportSheet');
}

const FREQ_UNIT_LABELS = {
  daily: 'hari',
  weekly: 'minggu',
  monthly: 'bulan',
  yearly: 'tahun',
};

function summarizeRecurrence(rec) {
  if (!rec || rec.frequency === 'none') return 'Sekali';
  const unit = FREQ_UNIT_LABELS[rec.frequency] || rec.frequency;
  const step = rec.interval > 1 ? `Tiap ${rec.interval} ${unit}` : `Tiap ${unit}`;
  const end =
    rec.endType === 'count'
      ? ` · ${rec.count || 1}x`
      : rec.endType === 'until' && rec.until
        ? ` · s/d ${formatShortDM(rec.until)}`
        : '';
  return `${step}${end}`;
}

function buildWithdrawPlanFromForm() {
  const freq = $('withdrawFreq').value || 'none';
  const recurrence =
    freq === 'none'
      ? { frequency: 'none' }
      : {
          frequency: freq,
          interval: Math.max(1, Number($('withdrawInterval').value) || 1),
          daysOfWeek: freq === 'weekly' ? Array.from(withdrawWeekdays) : [],
          endType: withdrawRecEnd,
          count: withdrawRecEnd === 'count' ? Math.max(1, Number($('withdrawEndCount').value) || 1) : null,
          until: withdrawRecEnd === 'until' ? $('withdrawEndUntil').value || null : null,
        };
  return {
    id: editingWithdrawId || `w-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    targetDate: $('withdrawDate').value,
    amount: Math.max(0, Number($('withdrawAmount').value) || 0),
    kind: $('withdrawKind').value,
    note: $('withdrawNote').value.trim(),
    recurrence,
  };
}

function syncRecurrenceControlsUI() {
  const freq = $('withdrawFreq').value || 'none';
  $('withdrawRecurrenceBox').hidden = freq === 'none';
  $('withdrawIntervalUnit').textContent = FREQ_UNIT_LABELS[freq] || 'bulan';
  $('withdrawWeekdaysWrap').hidden = freq !== 'weekly';

  document.querySelectorAll('[data-rec-end]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.recEnd === withdrawRecEnd);
  });
  $('withdrawEndCountWrap').hidden = withdrawRecEnd !== 'count';
  $('withdrawEndUntilWrap').hidden = withdrawRecEnd !== 'until';

  document.querySelectorAll('#withdrawWeekdays .day-pill').forEach((btn) => {
    btn.classList.toggle('active', withdrawWeekdays.has(Number(btn.dataset.dow)));
  });
}

function renderWithdrawPlansList() {
  const listEl = $('withdrawPlansList');
  const plans = state.withdrawalPlans || [];
  $('clearWithdrawBtn').hidden = plans.length === 0;

  if (plans.length === 0) {
    listEl.innerHTML = `<div class="field-help">Belum ada jadwal tarik aktif. Isi form di bawah untuk menambah.</div>`;
    return;
  }

  const today = getEffectiveToday();
  listEl.innerHTML = plans
    .map((p) => {
      const nextOccs = expandWithdrawalOccurrences(p, today, 180, 3);
      const nextDate = nextOccs[0] ? formatShortDM(nextOccs[0].targetDate) : 'Selesai';
      const recLabel = summarizeRecurrence(p.recurrence);
      return `
        <div class="withdraw-plan-item">
          <div>
            <div class="wm-num" style="font-weight:600;">${escapeHtml(formatRupiah(p.amount))} · Next ${escapeHtml(nextDate)}</div>
            <div class="field-help" style="margin-top:2px;">${escapeHtml(recLabel)}${p.note ? ` · ${escapeHtml(p.note)}` : ''}</div>
          </div>
          <div class="withdraw-plan-actions">
            <button class="btn btn-xs" type="button" data-edit-withdraw="${escapeHtml(p.id)}">Edit</button>
            <button class="btn btn-xs btn-danger-outline" type="button" data-del-withdraw="${escapeHtml(p.id)}">×</button>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-edit-withdraw]').forEach((b) =>
    b.addEventListener('click', () => startEditWithdrawPlan(b.dataset.editWithdraw))
  );
  listEl.querySelectorAll('[data-del-withdraw]').forEach((b) =>
    b.addEventListener('click', () => deleteWithdrawPlan(b.dataset.delWithdraw))
  );
}

function resetWithdrawForm() {
  editingWithdrawId = null;
  $('withdrawFormTitle').textContent = 'Tambah Rencana Tarik';
  $('saveWithdrawBtn').textContent = 'Simpan Jadwal';
  $('cancelEditWithdrawBtn').hidden = true;
  $('withdrawDate').value = getEffectiveToday();
  $('withdrawAmount').value = '';
  $('withdrawKind').value = 'modal';
  $('withdrawFreq').value = 'none';
  $('withdrawInterval').value = '1';
  withdrawRecEnd = 'count';
  $('withdrawEndCount').value = '3';
  $('withdrawEndUntil').value = '';
  withdrawWeekdays = new Set();
  $('withdrawNote').value = '';
  syncRecurrenceControlsUI();
  updateWithdrawLivePreview();
}

function startEditWithdrawPlan(id) {
  const p = state.withdrawalPlans.find((x) => x.id === id);
  if (!p) return;
  editingWithdrawId = id;
  $('withdrawFormTitle').textContent = 'Edit Rencana Tarik';
  $('saveWithdrawBtn').textContent = 'Update Jadwal';
  $('cancelEditWithdrawBtn').hidden = false;
  $('withdrawDate').value = p.targetDate;
  $('withdrawAmount').value = p.amount;
  $('withdrawKind').value = p.kind || 'modal';
  const rec = p.recurrence || { frequency: 'none' };
  $('withdrawFreq').value = rec.frequency || 'none';
  $('withdrawInterval').value = String(rec.interval || 1);
  withdrawRecEnd = rec.endType || 'count';
  $('withdrawEndCount').value = String(rec.count || 3);
  $('withdrawEndUntil').value = rec.until || '';
  withdrawWeekdays = new Set(Array.isArray(rec.daysOfWeek) ? rec.daysOfWeek : []);
  $('withdrawNote').value = p.note || '';
  syncRecurrenceControlsUI();
  updateWithdrawLivePreview();
}

function deleteWithdrawPlan(id) {
  const idx = state.withdrawalPlans.findIndex((x) => x.id === id);
  if (idx === -1) return;
  const removed = state.withdrawalPlans[idx];
  state.withdrawalPlans.splice(idx, 1);
  if (editingWithdrawId === id) resetWithdrawForm();
  saveState();
  renderWithdrawPlansList();
  runOptimizer();
  renderCalculatorResults();
  if (state.activePage === 'porto') renderPortoPage();
  showToast('Jadwal tarik dihapus', () => {
    state.withdrawalPlans.splice(idx, 0, removed);
    saveState();
    renderWithdrawPlansList();
    runOptimizer();
    renderCalculatorResults();
    if (state.activePage === 'porto') renderPortoPage();
  });
}

function updateWithdrawLivePreview() {
  const plan = buildWithdrawPlanFromForm();
  $('withdrawAmountFmt').textContent = formatRupiah(plan.amount);

  if (!plan.targetDate || plan.amount <= 0) {
    $('withdrawLivePreview').textContent = 'Isi tanggal mulai & nominal untuk melihat jadwal & deadline cair.';
    return;
  }

  const occs = expandWithdrawalOccurrences(plan, getEffectiveToday(), 365, 5);
  if (occs.length === 0) {
    $('withdrawLivePreview').textContent = 'Tanggal tarik sudah lewat.';
    return;
  }

  const previewDates = occs
    .map((o) =>
      o.isTargetWeekend
        ? `${formatShortDM(o.targetDate)} (→Jum ${formatShortDM(o.deadlineDate)})`
        : formatShortDM(o.targetDate)
    )
    .join(' · ');

  const totalCountNote =
    plan.recurrence.frequency !== 'none' && plan.recurrence.endType === 'count'
      ? `Total ${plan.recurrence.count}x = <b>${formatRupiah(plan.amount * plan.recurrence.count)}</b><br/>`
      : '';

  $('withdrawLivePreview').innerHTML = `${totalCountNote}Jadwal berikutnya: <b>${escapeHtml(previewDates)}</b>`;
}

function openWithdrawSheet() {
  renderWithdrawPlansList();
  resetWithdrawForm();
  openSheet('withdrawSheet');
}

function openMutationSheet(presetType = 'transfer_profit', presetAmount = '') {
  $('mutationType').value = presetType;
  $('mutationDate').value = getEffectiveToday();
  $('mutationAmount').value = presetAmount ? Math.round(presetAmount) : '';
  $('mutationNote').value = '';
  $('mutationAmountFmt').textContent = formatRupiah(presetAmount || 0);
  openSheet('mutationSheet');
}

// ==================== Setting Rendering ====================
function renderSettingPage() {
  applyTheme(state.theme);
  document.querySelectorAll('[data-porto-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.portoView === (state.portoViewMode || 'card'));
  });
  $('sortBySelect').value = state.sortBy || 'modal_asc';
  $('minAprEnabled').checked = Boolean(state.minAprEnabled);
  $('minAprValue').value = state.minAprValue || 105;
  $('minAprValueWrap').hidden = !state.minAprEnabled;
  $('autoCompoundEnabled').checked = Boolean(state.autoCompoundEnabled);
  $('syncPortoEnabled').checked = Boolean(state.syncPortoEnabled);
  $('myTag').value = state.myTag || 'vivi';
  $('todayDate').value = state.todayDate || '';
  $('unitSelect').value = String(state.unit);
  $('marketCountMeta').textContent = `${state.marketHistory.length} slot dapur tersimpan`;

  const nativeSec = $('settingNativeSection');
  if (nativeSec) {
    const hasNative = Boolean(window.DapurNative);
    nativeSec.hidden = !hasNative;
    if (hasNative) {
      const granted = Boolean(window.DapurNative.hasNotificationAccess?.());
      const stEl = $('nativeNotifStatus');
      stEl.textContent = granted ? 'Izin Notifikasi: Aktif' : 'Izin Notifikasi: Belum diizinkan';
      stEl.className = granted ? 'is-green' : 'is-warn';
      $('nativeAlarmEnabled').checked = state.nativeAlarmEnabled !== false;
      $('nativeGroupFilter').value = state.nativeGroupFilter ?? 'Dapur Group';
      $('nativeSenderFilter').value = state.nativeSenderFilter ?? 'Liana 54';
      const audioName = window.DapurNative.getAlarmAudioName?.() || '';
      const audioEl = $('nativeAlarmAudioName');
      const resetAudioBtn = $('resetAlarmAudioBtn');
      if (audioEl) {
        audioEl.textContent = audioName
          ? `Suara alarm: ${audioName}`
          : 'Suara alarm: Default sistem';
      }
      if (resetAudioBtn) resetAudioBtn.hidden = !audioName;
    }
  }
}

// ==================== Clipboard & Share Helpers ====================
async function copyText(text, successMsg) {
  if (!text) return;
  if (window.DapurNative && typeof window.DapurNative.writeClipboard === 'function') {
    window.DapurNative.writeClipboard(text);
    showToast(successMsg);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(successMsg);
  }
}

function openWhatsApp(text) {
  if (!text) return;
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
}

// ==================== Event Wiring ====================
function bindEvents() {
  // Bottom nav
  document.querySelectorAll('.bottom-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchPage(btn.dataset.page));
  });

  // Header chip -> Setting
  $('headerMetaChip').addEventListener('click', () => switchPage('setting'));

  // Toast Undo
  $('toastUndoBtn').addEventListener('click', () => {
    if (undoCallback) {
      const fn = undoCallback;
      undoCallback = null;
      $('toast').hidden = true;
      fn();
    }
  });

  // Close sheets
  document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => closeSheet(btn.dataset.closeSheet));
  });
  document.querySelectorAll('.sheet-backdrop').forEach((bd) => {
    bd.addEventListener('click', (e) => {
      if (e.target === bd) bd.hidden = true;
    });
  });

  // Calculator inputs
  $('groupInput').addEventListener('input', (e) => {
    state.groupText = e.target.value;
    saveState();
    runParseAndOptimize({ autoSelect: true, captureMarket: true });
  });

  $('pasteBtn').addEventListener('click', async () => {
    try {
      let text = '';
      if (window.DapurNative && typeof window.DapurNative.readClipboard === 'function') {
        text = window.DapurNative.readClipboard() || '';
      } else {
        text = await navigator.clipboard.readText();
      }
      if (!text) {
        showToast('Clipboard kosong');
        return;
      }
      state.groupText = text;
      $('groupInput').value = text;
      saveState();
      runParseAndOptimize({ autoSelect: true, captureMarket: true });
      showToast('Chat ditempel & dihitung');
    } catch {
      showToast('Tempel manual di kotak chat (izin clipboard diblokir)');
      $('groupInput').focus();
    }
  });

  $('clearBtn').addEventListener('click', () => {
    const prev = state.groupText;
    if (!prev) return;
    state.groupText = '';
    $('groupInput').value = '';
    selectedIds = new Set();
    saveState();
    runParseAndOptimize({ autoSelect: false, captureMarket: false });
    showToast('Chat dihapus', () => {
      state.groupText = prev;
      $('groupInput').value = prev;
      saveState();
      runParseAndOptimize({ autoSelect: true, captureMarket: false });
    });
  });

  $('uangGue').addEventListener('input', (e) => {
    state.uangGue = e.target.value;
    saveState();
    runOptimizer();
    renderCalculatorResults();
  });

  $('saldoBandar').addEventListener('input', (e) => {
    state.saldoBandar = e.target.value;
    state.saldoBandarManual = e.target.value !== '';
    saveState();
    runOptimizer();
    renderCalculatorResults();
  });

  $('syncFromPortoBtn').addEventListener('click', () => {
    const ledger = computeInvestorLedger(state.porto, state.mutations);
    state.uangGue = String(Math.round(ledger.estimatedCashOnHand));
    $('uangGue').value = state.uangGue;
    saveState();
    runOptimizer();
    renderCalculatorResults();
    showToast(`Diisi ${formatRupiah(ledger.estimatedCashOnHand)} dari kas bebas Portofolio`);
  });

  $('modePerDay').addEventListener('click', () => {
    state.mode = 'perDay';
    saveState();
    runOptimizer();
    renderCalculatorResults();
  });

  $('modeTotal').addEventListener('click', () => {
    state.mode = 'total';
    saveState();
    runOptimizer();
    renderCalculatorResults();
  });

  $('recalcBtn').addEventListener('click', () => {
    runOptimizer();
    renderCalculatorResults();
    showToast('Pilihan dihitung ulang otomatis');
  });

  // Offer card click / toggle
  $('offersList').addEventListener('click', (e) => {
    const card = e.target.closest('.offer-card');
    if (!card || card.classList.contains('is-taken')) return;
    const id = card.dataset.offerId;
    if (selectedIds.has(id)) selectedIds.delete(id);
    else selectedIds.add(id);
    renderCalculatorResults();
  });

  $('offersList').addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    const card = e.target.closest('.offer-card');
    if (!card || card.classList.contains('is-taken')) return;
    e.preventDefault();
    const id = card.dataset.offerId;
    if (selectedIds.has(id)) selectedIds.delete(id);
    else selectedIds.add(id);
    renderCalculatorResults();
  });

  $('saveSelectedToPortoBtn').addEventListener('click', saveSelectedOffersToPorto);

  $('copyGroupBtn').addEventListener('click', () => {
    const lineIdx = new Set(
      parsedResult.offers.filter((o) => selectedIds.has(o.id)).map((o) => o.lineIndex)
    );
    const txt = buildReplyText(state.groupText, lineIdx, state.myTag || 'vivi');
    copyText(txt, 'Balasan grup tersalin');
  });

  $('copyMineBtn').addEventListener('click', () => {
    const lineIdx = new Set(
      parsedResult.offers.filter((o) => selectedIds.has(o.id)).map((o) => o.lineIndex)
    );
    const txt = buildMyLinesOnly(state.groupText, lineIdx, state.myTag || 'vivi');
    if (!txt) {
      showToast('Belum ada dapur yang dipilih');
      return;
    }
    copyText(txt, 'Dapur pilihan tersalin');
  });

  $('shareWaBtn').addEventListener('click', () => {
    const lineIdx = new Set(
      parsedResult.offers.filter((o) => selectedIds.has(o.id)).map((o) => o.lineIndex)
    );
    const txt = buildReplyText(state.groupText, lineIdx, state.myTag || 'vivi');
    openWhatsApp(txt);
  });

  $('copyTopupBtn').addEventListener('click', () => {
    const selectedOffers = parsedResult.offers.filter((o) => selectedIds.has(o.id));
    const summary = computeSummary(selectedOffers, {
      uangGue: Number(state.uangGue) || 0,
      saldoBandar: Number(state.saldoBandar) || 0,
    });
    const plain = String(Math.round(summary.topup * state.unit));
    copyText(plain, `Nominal ${plain} tersalin`);
  });

  // Portofolio controls
  $('trendAvgBtn')?.addEventListener('click', () => {
    state.trendMetric = 'avg';
    saveState();
    renderTrendChart();
  });
  $('trendMaxBtn')?.addEventListener('click', () => {
    state.trendMetric = 'max';
    saveState();
    renderTrendChart();
  });
  $('trendWeekBtn').addEventListener('click', () => {
    state.trendGranularity = 'week';
    saveState();
    renderTrendChart();
  });
  $('trendDayBtn').addEventListener('click', () => {
    state.trendGranularity = 'day';
    saveState();
    renderTrendChart();
  });

  $('openReportBtn').addEventListener('click', openReportSheet);
  $('openWithdrawPlanBtn').addEventListener('click', openWithdrawSheet);
  $('openMutationBtn').addEventListener('click', () => openMutationSheet());
  $('toggleManualFormBtn').addEventListener('click', () => {
    const sec = $('manualPortoSection');
    sec.hidden = !sec.hidden;
    if (!sec.hidden && !editingPortoId) resetManualPortoForm();
  });
  $('portoCancelEditBtn').addEventListener('click', () => {
    editingPortoId = null;
    $('manualPortoSection').hidden = true;
  });

  ['portoInvestDate', 'portoCairDate', 'portoModal', 'portoProfit'].forEach((id) => {
    $(id).addEventListener('input', updateManualPortoPreview);
  });

  $('portoForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const entry = enrichPortoEntry({
      id: editingPortoId || undefined,
      investDate: $('portoInvestDate').value,
      cairDate: $('portoCairDate').value,
      modal: Number($('portoModal').value) || 0,
      profit: Number($('portoProfit').value) || 0,
      note: $('portoNote').value,
      isCair: $('portoIsCair').checked,
    });

    if (editingPortoId) {
      const idx = state.porto.findIndex((x) => x.id === editingPortoId);
      if (idx !== -1) state.porto[idx] = entry;
      editingPortoId = null;
      showToast('Catatan dapur diperbarui');
    } else {
      state.porto.push(entry);
      showToast('Dapur disimpan ke Portofolio');
    }
    saveState();
    $('manualPortoSection').hidden = true;
    resetManualPortoForm();
    renderPortoPage();
  });

  $('portoTabDeals').addEventListener('click', () => {
    state.portoSubtab = 'deals';
    saveState();
    renderPortoPage();
  });
  $('portoTabMutations').addEventListener('click', () => {
    state.portoSubtab = 'mutations';
    saveState();
    renderPortoPage();
  });

  document.querySelectorAll('#portoDealFilters .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.portoFilter = btn.dataset.filter;
      saveState();
      renderPortoDealsList();
    });
  });

  // Report sheet
  document.querySelectorAll('#reportPeriodPills .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reportPeriod = btn.dataset.period;
      document.querySelectorAll('#reportPeriodPills .filter-pill').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      $('reportCustomRange').hidden = state.reportPeriod !== 'custom';
      saveState();
      renderReportPreview();
    });
  });
  $('reportStart').addEventListener('input', (e) => {
    state.reportCustomStart = e.target.value;
    renderReportPreview();
  });
  $('reportEnd').addEventListener('input', (e) => {
    state.reportCustomEnd = e.target.value;
    renderReportPreview();
  });
  $('copyReportBtn').addEventListener('click', () =>
    copyText($('reportPreview').textContent, 'Laporan investor tersalin')
  );
  $('shareReportWaBtn').addEventListener('click', () =>
    openWhatsApp($('reportPreview').textContent)
  );

  // Withdrawal plan sheet (multi + GCal recurring)
  $('newWithdrawPlanBtn').addEventListener('click', resetWithdrawForm);
  $('cancelEditWithdrawBtn').addEventListener('click', resetWithdrawForm);
  $('withdrawFreq').addEventListener('change', () => {
    syncRecurrenceControlsUI();
    updateWithdrawLivePreview();
  });
  document.querySelectorAll('[data-rec-end]').forEach((btn) => {
    btn.addEventListener('click', () => {
      withdrawRecEnd = btn.dataset.recEnd;
      syncRecurrenceControlsUI();
      updateWithdrawLivePreview();
    });
  });
  document.querySelectorAll('#withdrawWeekdays .day-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dow = Number(btn.dataset.dow);
      if (withdrawWeekdays.has(dow)) withdrawWeekdays.delete(dow);
      else withdrawWeekdays.add(dow);
      syncRecurrenceControlsUI();
      updateWithdrawLivePreview();
    });
  });
  ['withdrawDate', 'withdrawAmount', 'withdrawKind', 'withdrawInterval', 'withdrawEndCount', 'withdrawEndUntil'].forEach((id) => {
    $(id).addEventListener('input', updateWithdrawLivePreview);
  });
  $('withdrawForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const plan = buildWithdrawPlanFromForm();
    if (!plan.targetDate || plan.amount <= 0) return;

    if (editingWithdrawId) {
      const idx = state.withdrawalPlans.findIndex((x) => x.id === editingWithdrawId);
      if (idx !== -1) state.withdrawalPlans[idx] = plan;
      showToast('Jadwal tarik diperbarui');
    } else {
      state.withdrawalPlans.push(plan);
      showToast('Jadwal tarik ditambahkan');
    }
    saveState();
    renderWithdrawPlansList();
    resetWithdrawForm();
    runOptimizer();
    renderCalculatorResults();
    if (state.activePage === 'porto') renderPortoPage();
  });
  $('clearWithdrawBtn').addEventListener('click', () => {
    const prev = state.withdrawalPlans.slice();
    state.withdrawalPlans = [];
    saveState();
    renderWithdrawPlansList();
    resetWithdrawForm();
    runOptimizer();
    renderCalculatorResults();
    if (state.activePage === 'porto') renderPortoPage();
    showToast('Semua jadwal tarik dihapus', () => {
      state.withdrawalPlans = prev;
      saveState();
      renderWithdrawPlansList();
      runOptimizer();
      renderCalculatorResults();
      if (state.activePage === 'porto') renderPortoPage();
    });
  });

  // Mutation sheet
  $('mutationAmount').addEventListener('input', (e) => {
    $('mutationAmountFmt').textContent = formatRupiah(e.target.value);
  });
  $('mutationForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const mut = {
      id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: $('mutationType').value,
      date: $('mutationDate').value || getEffectiveToday(),
      amount: Math.max(0, Number($('mutationAmount').value) || 0),
      note: $('mutationNote').value.trim(),
    };
    if (mut.amount <= 0) return;
    state.mutations.push(mut);
    saveState();
    closeSheet('mutationSheet');
    renderPortoPage();
    showToast(`${MUTATION_LABELS[mut.type]} tercatat`);
  });

  // Setting controls
  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.themeOpt);
      saveState();
    });
  });

  document.querySelectorAll('[data-porto-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.portoViewMode = btn.dataset.portoView === 'table' ? 'table' : 'card';
      saveState();
      renderSettingPage();
      if (state.activePage === 'porto') renderPortoDealsList();
      showToast(`Tampilan Portofolio: ${state.portoViewMode === 'table' ? 'Tabel' : 'Card'}`);
    });
  });

  $('autoCompoundEnabled').addEventListener('change', (e) => {
    state.autoCompoundEnabled = e.target.checked;
    saveState();
    showToast(
      state.autoCompoundEnabled
        ? 'Auto-compound aktif: profit cair otomatis masuk modal'
        : 'Auto-compound dimatikan'
    );
  });

  // Native Android APK settings
  $('openNotifPermBtn')?.addEventListener('click', () => {
    window.DapurNative?.openNotificationAccessSettings?.();
  });
  $('nativeAlarmEnabled')?.addEventListener('change', (e) => {
    state.nativeAlarmEnabled = e.target.checked;
    saveState();
    showToast(state.nativeAlarmEnabled ? 'Alarm slot dapur diaktifkan' : 'Alarm slot dapur dimatikan');
  });
  $('nativeGroupFilter')?.addEventListener('input', (e) => {
    state.nativeGroupFilter = e.target.value;
    saveState();
  });
  $('nativeSenderFilter')?.addEventListener('input', (e) => {
    state.nativeSenderFilter = e.target.value;
    saveState();
  });
  $('pickAlarmAudioBtn')?.addEventListener('click', () => {
    window.DapurNative?.pickAlarmAudio?.();
  });
  $('resetAlarmAudioBtn')?.addEventListener('click', () => {
    window.DapurNative?.clearAlarmAudio?.();
    renderSettingPage();
    showToast('Suara alarm kembali ke default sistem');
  });
  $('testAlarmBtn')?.addEventListener('click', () => {
    window.DapurNative?.testAlarm?.(state.groupText || '');
  });

  $('sortBySelect').addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    saveState();
    renderCalculatorResults();
  });

  $('minAprEnabled').addEventListener('change', (e) => {
    state.minAprEnabled = e.target.checked;
    $('minAprValueWrap').hidden = !state.minAprEnabled;
    saveState();
    runOptimizer();
    renderCalculatorResults();
  });

  $('minAprValue').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    if (v >= 50 && v <= 400) {
      state.minAprValue = v;
      saveState();
      runOptimizer();
      renderCalculatorResults();
    }
  });

  $('syncPortoEnabled').addEventListener('change', (e) => {
    state.syncPortoEnabled = e.target.checked;
    saveState();
    renderCalculatorMeta();
  });

  $('myTag').addEventListener('input', (e) => {
    state.myTag = e.target.value;
    saveState();
    runParseAndOptimize({ autoSelect: false, captureMarket: false });
  });

  $('todayDate').addEventListener('change', (e) => {
    state.todayDate = e.target.value;
    saveState();
    runParseAndOptimize({ autoSelect: true, captureMarket: false });
  });

  $('resetTodayBtn').addEventListener('click', () => {
    state.todayDate = '';
    $('todayDate').value = '';
    saveState();
    runParseAndOptimize({ autoSelect: true, captureMarket: false });
    showToast('Tanggal patokan kembali ke hari ini');
  });

  $('unitSelect').addEventListener('change', (e) => {
    state.unit = Number(e.target.value) === 1 ? 1 : 1000;
    saveState();
    renderCalculatorResults();
    if (state.activePage === 'porto') renderPortoPage();
  });

  // Import WA Chat (.txt) — strictly additive merge + dedup
  $('importWaBtn').addEventListener('click', () => $('importWaInput').click());
  $('importWaInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsedSnaps = parseWhatsAppChatHistory(text);
      const merged = mergeMarketSnapshots(state.marketHistory, parsedSnaps);
      state.marketHistory = merged.records;
      saveState();
      renderSettingPage();
      showToast(`+${merged.addedCount} slot baru masuk (${merged.skippedCount} duplikat dilewati)`);
    } catch {
      showToast('Gagal membaca file chat WA');
    }
  });

  // Export / Import JSON backup
  $('exportDataBtn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dapur-calc-backup-${getSystemTodayISO()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Backup JSON diunduh');
  });

  $('importDataBtn').addEventListener('click', () => $('importFileInput').click());
  $('importFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const incoming = JSON.parse(await file.text());
      // Merge marketHistory additively even on backup restore so nothing is lost
      const mergedMarket = mergeMarketSnapshots(
        state.marketHistory,
        Array.isArray(incoming.marketHistory) ? incoming.marketHistory : []
      );
      state = {
        ...defaultState(),
        ...incoming,
        marketHistory: mergedMarket.records,
      };
      saveState();
      hydrateInputs();
      applyTheme(state.theme);
      runParseAndOptimize({ autoSelect: true, captureMarket: false });
      renderPortoBadge();
      renderSettingPage();
      showToast('Backup berhasil diimpor');
    } catch {
      showToast('File backup tidak valid');
    }
  });

  $('clearPortoBtn').addEventListener('click', () => {
    if (state.porto.length === 0 && state.mutations.length === 0) {
      showToast('Portofolio sudah kosong');
      return;
    }
    const prevPorto = state.porto.slice();
    const prevMut = state.mutations.slice();
    state.porto = [];
    state.mutations = [];
    saveState();
    renderPortoBadge();
    showToast('Semua catatan portofolio dihapus', () => {
      state.porto = prevPorto;
      state.mutations = prevMut;
      saveState();
      renderPortoBadge();
      if (state.activePage === 'porto') renderPortoPage();
    });
  });

  // PWA install prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    $('installBtn').hidden = false;
  });
  $('installBtn').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    $('installBtn').hidden = true;
  });

  // System theme change listener
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (state.theme === 'system') applyTheme('system');
  });
}

function hydrateInputs() {
  $('groupInput').value = state.groupText || '';
  $('uangGue').value = state.uangGue || '';
  $('saldoBandar').value = state.saldoBandar || '';
}

function checkSharedTextParam() {
  const params = new URLSearchParams(window.location.search);
  const shared = params.get('text') || params.get('title');
  if (shared && shared.trim()) {
    state.groupText = shared.trim();
    state.activePage = 'calculator';
    saveState();
    window.history.replaceState({}, '', window.location.pathname);
  }
}

function init() {
  checkSharedTextParam();
  applyTheme(state.theme);
  hydrateInputs();
  bindEvents();
  runParseAndOptimize({ autoSelect: true, captureMarket: false });
  renderPortoBadge();
  switchPage(state.activePage);
  syncNativeBridge();
  pullNativePendingData();

  window.__dapurOnResume = () => {
    pullNativePendingData();
  };

  if ('serviceWorker' in navigator && window.location.hostname !== 'dapur.local') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

init();

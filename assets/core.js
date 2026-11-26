// 計畫 / 步驟 / 記事的共用判斷邏輯。
//
// 為什麼要獨立成一個檔案:手機提醒是由 GitHub Actions 在雲端跑的,
// 它必須和畫面上看到的完全一致 —— 畫面說「明天到期」,通知就不能說別的。
// 兩邊各寫一份一定會慢慢走鐘,所以這裡是唯一的版本,
// 瀏覽器端的 app.js 和伺服器端的 tools/send-reminders.mjs 都 import 它。
//
// 這個檔案裡不可以出現 DOM、Firebase、或任何只有瀏覽器才有的東西 ——
// Node 也要跑得動。純函式,不碰共用狀態。

import {
  STAGES, STAGE_IDS, STALE_DAYS, STUCK_DAYS, SETTLEMENT_GRACE_DAYS,
  DEFAULT_UNIT, PENDING_UNIT, INCOMING_TITLES,
  EXPENSE_STATUS_IDS, EXPENSE_STATUS_DEFAULT, COMMITTED_STATUSES, TRANSFER_WARN_PCT
} from "./config.js";

/* ---------------- 日期 ---------------- */

/** 今天的 YYYY-MM-DD(本地時區),用來和 <input type="date"> 的值直接字串比較 */
export function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Firestore Timestamp / Date / null → Date | null */
export function toDate(ts) {
  if (!ts) return null;
  if (typeof ts.toDate === "function") return ts.toDate();
  const d = new Date(ts);
  return isNaN(d) ? null : d;
}

/** 兩個 YYYY-MM-DD 相差幾天 */
export function daysBetween(a, b) {
  return Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);
}

/** YYYY-MM-DD 加上 n 天 */
export function addDays(ymd, n) {
  if (!ymd) return "";
  const d = new Date(ymd + "T00:00:00");
  if (isNaN(d)) return "";
  d.setDate(d.getDate() + n);
  return todayStr(d);
}

/* ---------------- 步驟 ---------------- */

/** 本次要做的步驟(排除標記為不適用的) */
export const activeSteps = (plan) => (plan.steps || []).filter((s) => s.status !== "na");

export const stageOf = (step) => (STAGE_IDS.includes(step.stage) ? step.stage : "execute");

export const STAGE_LABEL = Object.fromEntries(STAGES.map((s) => [s.id, s.label]));

/** 舊資料相容:執行結束日先看 endDate,沒有才回頭看早期的 dueDate */
export const deadlineOf = (plan) => plan.endDate || plan.dueDate || "";

/**
 * 結算期限 = 執行結束日 + 寬限天數。
 * 老師填的執行結束日不含送結算的時間,系統自動往後加。
 */
export const settlementDueOf = (plan) => addDays(deadlineOf(plan), SETTLEMENT_GRACE_DAYS);

/**
 * 步驟實際要對照的期限:自己填的優先;
 * 結案階段沒填的話,一律用計畫的結算期限。
 */
export function effectiveDue(step, plan) {
  if (step.due) return step.due;
  return stageOf(step) === "close" ? settlementDueOf(plan) : "";
}

export function progressOf(plan) {
  const steps = activeSteps(plan);          // 不適用的步驟不列入分母
  const done = steps.filter((s) => s.status === "done").length;
  return { done, total: steps.length, pct: steps.length ? Math.round((done / steps.length) * 100) : 0 };
}

/** 計畫狀態:已完成 > 逾期 > 待更新 > 進行中(today 可指定,方便測試與批次計算) */
export function statusOf(plan, today = todayStr()) {
  const { done, total } = progressOf(plan);
  if (total > 0 && done === total) return "done";

  // 整體期限用「結算期限」(執行結束日 + 寬限期),
  // 結案階段沒填期限的步驟也一律對照結算期限。
  const deadlines = [settlementDueOf(plan), ...activeSteps(plan)
    .filter((s) => s.status !== "done")
    .map((s) => effectiveDue(s, plan))].filter(Boolean);
  if (deadlines.some((d) => d < today)) return "overdue";

  const updated = toDate(plan.updatedAt);
  if (updated && (Date.now() - updated.getTime()) / 86400000 > STALE_DAYS) return "stale";
  return "active";
}

/** 這個計畫最早逾期的那個日期;沒逾期回空字串 */
export function earliestOverdue(plan, today = todayStr()) {
  return [settlementDueOf(plan), ...activeSteps(plan)
    .filter((s) => s.status !== "done")
    .map((s) => effectiveDue(s, plan))]
    .filter((d) => d && d < today)
    .sort()[0] || "";
}

/* ---------------- 公文位置 ---------------- */

/** 名字看起來就是等對方寄來的(核定函那類) */
export const looksIncoming = (title) => INCOMING_TITLES.includes((title || "").trim());

/**
 * 這是不是「等對方寄來」的文件(收文)。
 * 沒有這個欄位的舊資料就照名字猜 —— 這個功能上線前建的計畫,
 * 核定函一樣該當成收文,不用老師回去一個一個補勾。
 * 欄位存在就以欄位為準(包括老師刻意取消勾選的 false)。
 */
export const isIncoming = (step) =>
  step.incoming === undefined ? looksIncoming(step.title) : !!step.incoming;

/** 收文還沒到手上 —— 位置停在「尚未收到」而且還沒完成 */
export const isWaiting = (step) =>
  isIncoming(step) && step.location === PENDING_UNIT && step.status !== "done" && step.status !== "na";

/**
 * 等這份文件等了幾天。從「進行中」的起算日算起 ——
 * 送出去的文件從送出那天算,等別人寄來的當然從開始等那天算。
 */
export function daysWaiting(step, today = todayStr()) {
  if (!isWaiting(step) || !step.startedAt) return null;
  return daysBetween(step.startedAt, today);
}

/** 這個計畫正在等哪些文件寄來 */
export function documentsWaiting(plan) {
  return activeSteps(plan).filter(isWaiting).map((s) => ({
    title: s.title,
    days: daysWaiting(s)
  }));
}

/**
 * 這份文件是哪天送出去的。
 * 新資料直接看 sentAt;舊資料沒有這個欄位,就回頭查流轉紀錄裡
 * 最後一次送到目前這個單位的日期。
 */
export function sentAtOf(step, plan) {
  // 「尚未收到」不是我們送出去的,沒有送出日期可言
  if (!step.location || step.location === DEFAULT_UNIT || step.location === PENDING_UNIT) return "";
  if (step.sentAt) return step.sentAt;
  const hit = [...(plan.flow || [])]
    .filter((f) => f.to === step.location)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
  return hit?.date || "";
}

/** 這份文件已經在對方那裡放了幾天;null = 不在外面或算不出來 */
export function daysAway(step, plan, today = todayStr()) {
  if (step.status === "done" || step.status === "na") return null;
  const at = sentAtOf(step, plan);
  return at ? daysBetween(at, today) : null;
}

export const isStuck = (step, plan, today = todayStr()) => {
  const d = daysAway(step, plan, today);
  return d !== null && d >= STUCK_DAYS;
};

/** 這個計畫有沒有卡關的公文 */
export function hasStuckDoc(plan, today = todayStr()) {
  return activeSteps(plan).some((s) => isStuck(s, plan, today));
}

/** 卡最久的那一份:{ title, unit, days };沒有就回 null */
export function worstStuck(plan, today = todayStr()) {
  return activeSteps(plan)
    .filter((s) => isStuck(s, plan, today))
    .map((s) => ({ title: s.title, unit: s.location, days: daysAway(s, plan, today) }))
    .sort((a, b) => b.days - a.days)[0] || null;
}

/**
 * 還在外面的文件:有指定所在單位、而且不是「承辦人手上」、也還沒完成的步驟。
 * 公文位置是掛在每一份文件(步驟)上的,不是整個計畫共用一個位置。
 */
export function documentsOut(plan, today = todayStr()) {
  const byUnit = new Map();
  activeSteps(plan)
    .filter((s) => s.location && s.location !== DEFAULT_UNIT
      && s.location !== PENDING_UNIT && s.status !== "done")
    .forEach((s) => {
      const cur = byUnit.get(s.location) || { titles: [], days: null };
      cur.titles.push(s.title);
      const d = daysAway(s, plan, today);
      if (d !== null && (cur.days === null || d > cur.days)) cur.days = d;
      byUnit.set(s.location, cur);
    });
  // 同一個單位的多份文件收成一則,卡片才不會被一長串小標籤淹沒
  return [...byUnit].map(([unit, v]) => ({
    unit,
    title: v.titles.length === 1 ? v.titles[0] : `${v.titles[0]} 等 ${v.titles.length} 份`,
    days: v.days,
    stuck: v.days !== null && v.days >= STUCK_DAYS
  }));
}

/* ---------------- 經費記帳 ---------------- */

/**
 * 金額一律當整數元處理。
 * 資料庫裡可能存到字串(舊資料、或表單沒轉型),這裡統一收斂,
 * 算不出數字的就當 0 —— 記帳的加總絕對不能冒出 NaN 傳染整張卡片。
 */
const money0 = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : 0;
};

/**
 * 千分位。自己寫而不用 toLocaleString,是因為這些字串也會進手機通知 ——
 * 雲端那支排程程式跑在 GitHub Actions 的機器上,語系和時區都不是台灣,
 * 靠 Intl 的話畫面和通知可能長得不一樣。
 */
export const groupDigits = (n) => {
  const s = String(Math.abs(money0(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return money0(n) < 0 ? `-${s}` : s;
};

export const budgetOf = (plan) => Math.max(0, money0(plan.budget));

/** 概算細項。沒有這個欄位 = 只寫了總額,不分項 */
export const budgetItemsOf = (plan) =>
  (Array.isArray(plan.budgetItems) ? plan.budgetItems : []).filter((b) => b && b.id);

export const expensesOf = (plan) => (Array.isArray(plan.expenses) ? plan.expenses : []);

export const transfersOf = (plan) =>
  (Array.isArray(plan.transfers) ? plan.transfers : []).filter((t) => t && t.from && t.to);

export const hasBudgetItems = (plan) => budgetItemsOf(plan).length > 0;

/** 一筆支出的狀態。認不得的一律當「已核銷」—— 寧可把餘額算少,不要算多 */
export const expenseStatusOf = (e) =>
  EXPENSE_STATUS_IDS.includes(e?.status) ? e.status : EXPENSE_STATUS_DEFAULT;

/** 把一疊支出依狀態加總 */
export function sumByStatus(rows) {
  const out = Object.fromEntries(EXPENSE_STATUS_IDS.map((s) => [s, 0]));
  (rows || []).forEach((e) => { out[expenseStatusOf(e)] += money0(e.amount); });
  // 已經確定要出去的錢(請購中 + 已核銷)。預計不算 —— 那只是估算。
  out.used = COMMITTED_STATUSES.reduce((n, s) => n + out[s], 0);
  return out;
}

/**
 * 這個細項被勻進來多少、勻出去多少。
 * 勻支只在計畫內部搬錢,所以兩邊相加永遠是 0,核定總額不會被動到。
 */
export function transferFlow(plan, itemId) {
  let inAmt = 0;
  let outAmt = 0;
  transfersOf(plan).forEach((t) => {
    const a = Math.max(0, money0(t.amount));
    if (t.to === itemId) inAmt += a;
    if (t.from === itemId) outAmt += a;
  });
  return { in: inAmt, out: outAmt, net: inAmt - outAmt };
}

/** 未分類那一格的 id。有細項的計畫裡,沒掛細項的支出會落到這裡 */
export const UNASSIGNED = "";
export const UNASSIGNED_LABEL = "未分類";

/**
 * 每個概算細項的預算與花用情形。
 *
 *   可用預算 = 原核定 + 勻入 − 勻出      ← 原核定永遠保留,查得到核定函上的數字
 *   可用餘額 = 可用預算 − 已核銷 − 請購中
 *
 * 有細項的計畫裡,沒掛到任何細項的支出(例如先記帳、後來才補細項的)
 * 會另外收成一格「未分類」,不會憑空消失。
 */
export function itemSummaries(plan) {
  const items = budgetItemsOf(plan);
  const ids = new Set(items.map((b) => b.id));
  const rows = items.map((b) => {
    const base = Math.max(0, money0(b.amount));
    const flow = transferFlow(plan, b.id);
    const budget = base + flow.net;
    const sums = sumByStatus(expensesOf(plan).filter((e) => e.item === b.id));
    return {
      id: b.id,
      name: b.name || "(未命名)",
      flexible: !!b.flexible,
      base,
      transferIn: flow.in,
      transferOut: flow.out,
      net: flow.net,
      budget,
      ...sums,
      available: budget - sums.used,
      over: sums.used > budget,
      // 核定函常寫「得在原核定 ○% 內勻支」。規定各計畫不同,所以只提醒不擋。
      overTransferCap: TRANSFER_WARN_PCT > 0 && base > 0
        && flow.out > base * TRANSFER_WARN_PCT / 100,
      unassigned: false
    };
  });

  if (!rows.length) return rows;

  // 沒掛細項的那些支出
  const loose = expensesOf(plan).filter((e) => !ids.has(e.item));
  if (loose.length) {
    const sums = sumByStatus(loose);
    // 核定總額還沒編進細項的那部分,就是未分類實際能用的額度
    const spare = Math.max(0, budgetOf(plan) - items.reduce((n, b) => n + Math.max(0, money0(b.amount)), 0));
    rows.push({
      id: UNASSIGNED,
      name: UNASSIGNED_LABEL,
      flexible: false,
      base: spare,
      transferIn: 0, transferOut: 0, net: 0,
      budget: spare,
      ...sums,
      available: spare - sums.used,
      over: sums.used > spare,
      overTransferCap: false,
      unassigned: true
    });
  }
  return rows;
}

/**
 * 整個計畫的經費概況。
 *
 * 分母一律是核定總額,不是細項合計 —— 核定函寫多少才是真正的上限。
 * 細項合計和核定對不起來時由 gap 講出來,不會偷偷用細項合計取代核定。
 */
export function budgetSummary(plan) {
  const total = budgetOf(plan);
  const items = budgetItemsOf(plan);
  const itemsTotal = items.reduce((n, b) => n + Math.max(0, money0(b.amount)), 0);
  const sums = sumByStatus(expensesOf(plan));
  const available = total - sums.used;
  return {
    total,
    hasItems: items.length > 0,
    itemsTotal,
    // 正數 = 還有沒編進細項的錢;負數 = 細項編超過核定了
    gap: total - itemsTotal,
    planned: sums.planned,
    ordered: sums.ordered,
    cleared: sums.cleared,
    used: sums.used,
    available,
    // 連「預計」都花下去之後還剩多少。負數代表照目前的規劃會超支。
    projected: available - sums.planned,
    pct: total > 0 ? Math.round(sums.used / total * 100) : 0,
    over: total > 0 && sums.used > total,
    // 完全沒經費的計畫(沒填核定、也沒記任何帳)不必顯示經費區
    active: total > 0 || expensesOf(plan).length > 0
  };
}

/**
 * 結算時該繳回多少。
 * 只看「已核銷」—— 請購中的還沒結,算進來會把該繳的金額算少。
 */
export function settlementLeftover(plan) {
  const s = budgetSummary(plan);
  return Math.max(0, s.total - s.cleared);
}

/**
 * 勻支擋不擋得過去。回空字串 = 可以,回字串 = 不行的理由。
 *
 * 兩邊都必須勾了「可勻支」,而且不能把已經花掉的錢勻走
 * (勻出上限就是該細項的可用餘額)。
 */
export function transferProblem(plan, { from, to, amount } = {}) {
  const rows = itemSummaries(plan);
  const f = rows.find((r) => r.id === from && !r.unassigned);
  const t = rows.find((r) => r.id === to && !r.unassigned);
  const a = money0(amount);

  if (!f) return "找不到要勻出的細項";
  if (!t) return "找不到要勻入的細項";
  if (f.id === t.id) return "勻出和勻入不能是同一個細項";
  if (a <= 0) return "勻支金額要大於 0";
  if (!f.flexible) return `「${f.name}」沒有勾「可勻支」,不能從這裡勻出去`;
  if (!t.flexible) return `「${t.name}」沒有勾「可勻支」,不能勻進來`;
  if (a > f.available) {
    return f.available <= 0
      ? `「${f.name}」已經沒有可以勻出的餘額了`
      : `「${f.name}」最多只能勻出 ${groupDigits(f.available)} 元(已經花掉的不能勻走)`;
  }
  return "";
}

/** 一筆支出擋不擋得過去。回空字串 = 可以 */
export function expenseProblem(plan, e = {}) {
  if (!String(e.title || "").trim()) return "請填摘要,之後才看得出來這筆是什麼";
  if (money0(e.amount) <= 0) return "金額要大於 0";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.date || ""))) return "請填日期";
  if (e.item && !budgetItemsOf(plan).some((b) => b.id === e.item)) return "找不到這個概算細項";
  return "";
}

/**
 * 這個計畫的經費有沒有要提醒的事。手機提醒和卡片共用同一套判斷。
 * 回傳陣列,沒事就是空的。
 */
export function budgetAlerts(plan, today = todayStr()) {
  const s = budgetSummary(plan);
  if (!s.active) return [];
  const out = [];

  if (s.over) {
    out.push({ kind: "over", amount: s.used - s.total,
      text: `已支出超過核定 ${groupDigits(s.used - s.total)} 元` });
  } else if (s.projected < 0) {
    out.push({ kind: "projected", amount: -s.projected,
      text: `含預計支出會超過核定 ${groupDigits(-s.projected)} 元` });
  }

  itemSummaries(plan).filter((r) => r.over && !r.unassigned).forEach((r) => {
    out.push({ kind: "item-over", item: r.name, amount: r.used - r.budget,
      text: `「${r.name}」超出可用預算 ${groupDigits(r.used - r.budget)} 元` });
  });

  // 結算期限過了還有剩餘款沒處理 —— 剩餘款要繳回,拖著會被追
  const due = settlementDueOf(plan);
  const left = settlementLeftover(plan);
  if (left > 0 && due && due < today && s.total > 0) {
    out.push({ kind: "leftover", amount: left,
      text: `結算期限已過,剩餘款 ${groupDigits(left)} 元尚未處理` });
  }

  return out;
}

/* ---------------- 行事曆記事 ---------------- */

export const NOTE_SCOPES = [
  { id: "self", label: "只有自己" },
  { id: "dept", label: "同處室" },
  { id: "all",  label: "全校可看" }
];

/**
 * 舊記事沒有 scope 欄位,一律視為全校可看 —— 當初寫的時候就是全校共看,
 * 不能因為加了範圍功能就讓它們突然對所有人消失。
 */
export const noteScopeOf = (n) => (NOTE_SCOPES.some((x) => x.id === n.scope) ? n.scope : "all");

/**
 * 這個人看不看得到這則記事。
 * 「只有自己」的只有寫的人看得到,「同處室」的只有同處室的人看得到。
 * 資料層已經用查詢條件和安全規則擋過一次,這裡是第二道防線 ——
 * 發手機提醒時也走這一關,不能把別人的私人記事推到全校的手機上。
 */
export function canSeeNote(n, member) {
  const me = (member?.email || "").toLowerCase();
  if (me && (n.ownerEmail || "").toLowerCase() === me) return true;
  const scope = noteScopeOf(n);
  if (scope === "all") return true;
  if (scope === "dept") return !!n.dept && n.dept === member?.dept;
  return false;
}

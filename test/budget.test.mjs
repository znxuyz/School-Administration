// 經費記帳的測試:node test/budget.test.mjs
//
// 記帳的數字一旦算錯,老師會照著錯的餘額花錢,所以這裡測得比別處細。
// 重點放在三個地方:
//   1. 可用餘額有沒有把「請購中」扣掉(沒扣就會超支)
//   2. 勻支有沒有守住「總額不變」「不能勻走已經花掉的錢」「沒勾的不准動」
//   3. 補細項之前記的帳會不會憑空消失

import {
  budgetSummary, itemSummaries, transferFlow, settlementLeftover,
  transferProblem, expenseProblem, budgetAlerts, sumByStatus,
  hasBudgetItems, expenseStatusOf, groupDigits
} from "../assets/core.js";

let 失敗 = 0;
const ok = (name, pass, detail = "") => {
  console.log(`${pass ? "  ✓" : "  ✗"} ${name}${detail ? "  " + detail : ""}`);
  if (!pass) 失敗++;
};
const eq = (name, got, want) => ok(name, got === want, `得到 ${JSON.stringify(got)},應該是 ${JSON.stringify(want)}`);

const E = (amount, status, over = {}) => ({
  id: "e" + Math.random().toString(36).slice(2, 7),
  date: "2026-10-01", title: "支出", amount, status, item: "", ...over
});

/** 只寫總額、不分細項的計畫 */
const 總額計畫 = (expenses = []) => ({
  id: "p", title: "測試", budget: 100000, endDate: "2026-12-31", steps: [], expenses
});

/** 分了細項的計畫:業務費可勻支、人事費不可 */
const 細項計畫 = (over = {}) => ({
  id: "p", title: "測試", budget: 100000, endDate: "2026-12-31", steps: [],
  budgetItems: [
    { id: "b1", name: "業務費", amount: 60000, flexible: true },
    { id: "b2", name: "設備費", amount: 20000, flexible: true },
    { id: "b3", name: "人事費", amount: 20000, flexible: false }
  ],
  expenses: [], transfers: [], ...over
});

console.log("\n【可用餘額要扣掉請購中】");
{
  const p = 總額計畫([E(30000, "cleared"), E(12000, "ordered"), E(5000, "planned")]);
  const s = budgetSummary(p);
  eq("已核銷", s.cleared, 30000);
  eq("請購中", s.ordered, 12000);
  eq("預計不算進已支出", s.used, 42000);
  eq("可用餘額扣掉請購中", s.available, 58000);
  eq("把預計也花下去之後", s.projected, 53000);
  eq("百分比用核定當分母", s.pct, 42);
  ok("沒超支", !s.over);
}

console.log("\n【超支與預警】");
{
  const 超 = 總額計畫([E(90000, "cleared"), E(20000, "ordered")]);
  const s = budgetSummary(超);
  ok("已經超支", s.over);
  eq("超出多少", s.used - s.total, 10000);
  ok("提醒講得出超支", budgetAlerts(超).some((a) => a.kind === "over"));

  // 還沒超支,但照預計花下去就會超
  const 會超 = 總額計畫([E(90000, "cleared"), E(20000, "planned")]);
  ok("還沒超支", !budgetSummary(會超).over);
  eq("預估會超出", budgetSummary(會超).projected, -10000);
  const a = budgetAlerts(會超);
  ok("提醒講得出「含預計會超過」", a.some((x) => x.kind === "projected"), JSON.stringify(a));
}

console.log("\n【認不得的狀態一律當已核銷】");
{
  // 寧可把餘額算少也不要算多 —— 算多會讓人超支
  eq("空的當已核銷", expenseStatusOf({}), "cleared");
  eq("亂填的當已核銷", expenseStatusOf({ status: "怪東西" }), "cleared");
  const s = sumByStatus([E(1000, undefined), E(2000, "亂填")]);
  eq("都算進已核銷", s.cleared, 3000);
  eq("也都算進已支出", s.used, 3000);
}

console.log("\n【金額髒資料不會傳染】");
{
  const s = budgetSummary(總額計畫([E("3000", "cleared"), E(null, "cleared"), E("abc", "cleared")]));
  eq("字串數字收得進來", s.cleared, 3000);
  ok("沒有冒出 NaN", Number.isFinite(s.available) && Number.isFinite(s.pct));
}

console.log("\n【概算細項】");
{
  const p = 細項計畫({
    expenses: [
      E(50000, "cleared", { item: "b1" }),
      E(8000, "ordered", { item: "b1" }),
      E(20000, "cleared", { item: "b3" })
    ]
  });
  const rows = itemSummaries(p);
  const 業務 = rows.find((r) => r.id === "b1");
  eq("業務費可用預算", 業務.budget, 60000);
  eq("業務費已支出(含請購中)", 業務.used, 58000);
  eq("業務費可用餘額", 業務.available, 2000);
  ok("業務費沒超支", !業務.over);
  ok("人事費剛好用完,不算超支", !rows.find((r) => r.id === "b3").over);

  const s = budgetSummary(p);
  eq("細項合計", s.itemsTotal, 100000);
  eq("細項合計和核定對得起來", s.gap, 0);
  ok("認得出有細項", hasBudgetItems(p));
}

console.log("\n【細項合計和核定對不起來時要講出來】");
{
  const 少編 = 細項計畫({ budget: 120000 });
  eq("還有兩萬沒編進細項", budgetSummary(少編).gap, 20000);

  const 多編 = 細項計畫({ budget: 90000 });
  eq("細項編超過核定一萬", budgetSummary(多編).gap, -10000);
}

console.log("\n【補細項之前記的帳不會消失】");
{
  // 先只寫總額記了帳,後來才補概算細項 —— 那些帳沒掛細項,要落到「未分類」
  const p = 細項計畫({ budget: 120000, expenses: [E(7000, "cleared"), E(3000, "ordered", { item: "沒這個" })] });
  const rows = itemSummaries(p);
  const 未分類 = rows.find((r) => r.unassigned);
  ok("有未分類那一格", !!未分類);
  eq("沒掛細項的都收進來", 未分類.used, 10000);
  eq("未分類的額度 = 核定還沒編進細項的部分", 未分類.budget, 20000);
  ok("未分類不能參與勻支", !未分類.flexible);
  // 全案加總仍然看得到這些錢
  eq("全案已支出", budgetSummary(p).used, 10000);
}

console.log("\n【勻支:總額不變】");
{
  const p = 細項計畫({ transfers: [{ id: "t1", date: "2026-11-20", from: "b2", to: "b1", amount: 5000 }] });
  const rows = itemSummaries(p);
  eq("業務費勻進五千", rows.find((r) => r.id === "b1").budget, 65000);
  eq("設備費勻出五千", rows.find((r) => r.id === "b2").budget, 15000);
  eq("各細項可用預算的總和沒變", rows.reduce((n, r) => n + r.budget, 0), 100000);
  eq("核定總額完全沒被動到", budgetSummary(p).total, 100000);
  eq("原核定金額保留得住", rows.find((r) => r.id === "b2").base, 20000);

  const f = transferFlow(p, "b1");
  eq("勻入", f.in, 5000);
  eq("勻出", f.out, 0);
}

console.log("\n【勻支:擋不該勻的】");
{
  const p = 細項計畫({
    expenses: [E(55000, "cleared", { item: "b1" })]
  });
  eq("正常的勻支放行", transferProblem(p, { from: "b2", to: "b1", amount: 5000 }), "");

  ok("來源沒勾可勻支 → 擋",
    transferProblem(p, { from: "b3", to: "b1", amount: 1000 }).includes("人事費"));
  ok("目標沒勾可勻支 → 擋",
    transferProblem(p, { from: "b1", to: "b3", amount: 1000 }).includes("人事費"));
  ok("自己勻給自己 → 擋",
    transferProblem(p, { from: "b1", to: "b1", amount: 1000 }).length > 0);
  ok("金額 0 → 擋", transferProblem(p, { from: "b2", to: "b1", amount: 0 }).length > 0);
  ok("負數 → 擋", transferProblem(p, { from: "b2", to: "b1", amount: -500 }).length > 0);
  ok("找不到細項 → 擋", transferProblem(p, { from: "x", to: "b1", amount: 500 }).length > 0);
  ok("未分類不能當來源", transferProblem(p, { from: "", to: "b1", amount: 500 }).length > 0);

  // b1 原核定 60000,已花 55000,只剩 5000 能勻走
  eq("勻走剩下的可以", transferProblem(p, { from: "b1", to: "b2", amount: 5000 }), "");
  ok("勻走超過餘額 → 擋",
    transferProblem(p, { from: "b1", to: "b2", amount: 5001 }).includes("已經花掉的不能勻走"));
}

console.log("\n【勻支:不能勻走已經勻走過的】");
{
  // b2 原本 20000,已經勻出 15000,只剩 5000
  const p = 細項計畫({ transfers: [{ id: "t1", date: "2026-11-01", from: "b2", to: "b1", amount: 15000 }] });
  eq("再勻五千剛好", transferProblem(p, { from: "b2", to: "b1", amount: 5000 }), "");
  ok("再勻五千零一就不行", transferProblem(p, { from: "b2", to: "b1", amount: 5001 }).length > 0);
}

console.log("\n【勻支:超過兩成會提醒但不擋】");
{
  // b1 原核定 60000,勻出 15000 = 25% > 20%
  const p = 細項計畫({ transfers: [{ id: "t1", date: "2026-11-01", from: "b1", to: "b2", amount: 15000 }] });
  const r = itemSummaries(p).find((x) => x.id === "b1");
  ok("標出超過提醒門檻", r.overTransferCap);
  eq("但還是算得出來,沒有被擋掉", r.budget, 45000);

  const 少勻 = 細項計畫({ transfers: [{ id: "t1", date: "2026-11-01", from: "b1", to: "b2", amount: 12000 }] });
  ok("兩成以內不提醒", !itemSummaries(少勻).find((x) => x.id === "b1").overTransferCap);
}

console.log("\n【剩餘款只看已核銷】");
{
  // 請購中的還沒結,算進來會把該繳回的金額算少
  const p = 總額計畫([E(70000, "cleared"), E(20000, "ordered")]);
  eq("剩餘款", settlementLeftover(p), 30000);

  const 全核銷 = 總額計畫([E(100000, "cleared")]);
  eq("花完就沒有剩餘款", settlementLeftover(全核銷), 0);

  const 超支 = 總額計畫([E(110000, "cleared")]);
  eq("超支不會變成負的剩餘款", settlementLeftover(超支), 0);
}

console.log("\n【結算期限過了才提醒剩餘款】");
{
  // 結算期限 = endDate + 14 天
  const 未到 = 總額計畫([E(70000, "cleared")]);
  未到.endDate = "2026-12-31";
  ok("期限還沒到不吵", !budgetAlerts(未到, "2026-11-26").some((a) => a.kind === "leftover"));

  const 過期 = 總額計畫([E(70000, "cleared")]);
  過期.endDate = "2026-09-30";          // 結算期限 2026-10-14
  const a = budgetAlerts(過期, "2026-11-26");
  ok("期限過了就提醒", a.some((x) => x.kind === "leftover"), JSON.stringify(a));
  eq("講得出金額", a.find((x) => x.kind === "leftover").amount, 30000);
}

console.log("\n【沒有經費的計畫不要被經費功能打擾】");
{
  const 無經費 = { id: "p", title: "朝會", budget: 0, steps: [], endDate: "2026-01-01" };
  ok("不顯示經費區", !budgetSummary(無經費).active);
  eq("沒有任何提醒", budgetAlerts(無經費, "2026-11-26").length, 0);
  eq("沒有細項", itemSummaries(無經費).length, 0);
}

console.log("\n【一筆支出的檢查】");
{
  const p = 細項計畫();
  eq("正常的放行", expenseProblem(p, { title: "文具", amount: 1200, date: "2026-10-01", item: "b1" }), "");
  ok("沒摘要 → 擋", expenseProblem(p, { title: " ", amount: 100, date: "2026-10-01" }).length > 0);
  ok("金額 0 → 擋", expenseProblem(p, { title: "x", amount: 0, date: "2026-10-01" }).length > 0);
  ok("沒日期 → 擋", expenseProblem(p, { title: "x", amount: 100, date: "" }).length > 0);
  ok("日期格式不對 → 擋", expenseProblem(p, { title: "x", amount: 100, date: "2026/10/01" }).length > 0);
  ok("掛不存在的細項 → 擋",
    expenseProblem(p, { title: "x", amount: 100, date: "2026-10-01", item: "沒這個" }).length > 0);
  eq("不掛細項可以", expenseProblem(p, { title: "x", amount: 100, date: "2026-10-01", item: "" }), "");
}

console.log("\n【金額的千分位】");
{
  // 這些字串會原封不動進手機通知,而雲端那台機器的語系不是台灣,
  // 所以不能靠 toLocaleString —— 畫面和通知必須長一樣
  eq("三位數不加逗號", groupDigits(900), "900");
  eq("四位數", groupDigits(4100), "4,100");
  eq("七位數", groupDigits(1234567), "1,234,567");
  eq("剛好三位的倍數", groupDigits(1000), "1,000");
  eq("零", groupDigits(0), "0");
  eq("負數", groupDigits(-4100), "-4,100");
  ok("通知裡的金額有逗號",
    budgetAlerts(總額計畫([E(1100000, "cleared")])).some((a) => a.text.includes("1,000,000")),
    JSON.stringify(budgetAlerts(總額計畫([E(1100000, "cleared")]))));
}

console.log(失敗 ? `\n${失敗} 項失敗\n` : "\n全部通過\n");
process.exit(失敗 ? 1 : 0);

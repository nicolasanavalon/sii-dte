const data = window.FLUJO_CAJA_DATA;

const money = new Intl.NumberFormat("es-CL", {
  style: "currency",
  currency: "CLP",
  maximumFractionDigits: 0,
});
const number = new Intl.NumberFormat("es-CL");

const MONTH_NAMES = {
  Ene: "Enero",
  Feb: "Febrero",
  Mar: "Marzo",
  Abr: "Abril",
  May: "Mayo",
  Jun: "Junio",
  Jul: "Julio",
  Ago: "Agosto",
  Sep: "Septiembre",
  Oct: "Octubre",
  Nov: "Noviembre",
  Dic: "Diciembre",
};

const rowByLabel = new Map(data.rows.map((row) => [row.label, row]));
const incomeLabels = new Set(["Ventas en efectivo", "Ventas Transbank", "Otros ingresos", "Aporte socios"]);
const totalLabels = new Set(data.rows.filter((row) => row.kind === "total").map((row) => row.label));
const executiveYears = [2024, 2025, 2026];
const EXECUTIVE_MONTH_KEY = "flujoCaja.executiveMonth";
let currentMonth = data.activeMonth;
let executiveMonth = localStorage.getItem(EXECUTIVE_MONTH_KEY) || data.activeMonth;
let pendingBalance = 0;
const paymentCategories = ["Facturas", "Agrosuper", "Otros 1", "Otros 2", "Otros 3"];
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}
function paymentSum(expression) {
  if (!String(expression).trim()) return 0;
  const parts = String(expression).split("+").map((part) => part.trim());
  if (parts.some((part) => !/^(?:\d+|\d{1,3}(?:\.\d{3})+)$/.test(part))) return null;
  const result = parts.reduce((sum, part) => sum + Number(part.replace(/\./g, "")), 0);
  return Number.isSafeInteger(result) ? result : null;
}
function projectedSplit(amount) {
  const cash = Math.round(amount * 0.25);
  const cardGross = amount - cash;
  const cardNet = Math.round(cardGross * 0.97);
  return { cash, cardGross, cardNet, net: cash + cardNet };
}
function projectedSale(target, variation) {
  return positiveAmount(target * (1 + variation / 100));
}
const salesByMonth = {};
function readSaved(key) {
  try { return JSON.parse(localStorage.getItem(key) || "{}"); } catch { return {}; }
}
function positiveAmount(amount) {
  const parsed = Number(amount);
  return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : 0;
}
function monthSales(month = executiveMonth) {
  if (salesByMonth[month]) return salesByMonth[month];
  const saved = readSaved(`flujoCaja.pendingSales.${month}.v1`);
  const savedPlan = readSaved(`flujoCaja.salesPlan.${month}.v1`);
  const { shortName, year } = monthYear(month);
  const lastDay = new Date(year, monthIndex(shortName) + 1, 0).getDate();
  return salesByMonth[month] = {
    rows: Array.from({ length: lastDay }, (_, index) => {
      const day = index + 1;
      const row = saved?.[day] || {};
      return { day, total: positiveAmount(row.total), cash: positiveAmount(row.cash), cashPending: row.cashPending === true, cardPending: row.cardPending === true };
    }),
    payments: paymentCategories.map((category, index) => positiveAmount(savedPlan?.payments?.[category] ?? (index === 2 ? savedPlan?.payments?.Otros : 0))),
    paymentNames: paymentCategories.map((category, index) => index < 2 ? category : String(savedPlan?.paymentNames?.[index] || category)),
    paymentExpressions: paymentCategories.map((category, index) => String(savedPlan?.paymentExpressions?.[index] ?? savedPlan?.payments?.[category] ?? (index === 2 ? savedPlan?.payments?.Otros : "") ?? "")),
    targets: Array.from({ length: lastDay }, (_, index) => positiveAmount(savedPlan?.targets?.[index + 1] ?? savedPlan?.projections?.[index + 1])),
    variations: Array.from({ length: lastDay }, (_, index) => {
      const percentage = Number(savedPlan?.variations?.[index + 1]);
      return Number.isFinite(percentage) ? Math.max(-100, percentage) : 0;
    }),
  };
}
function saveMonthSales() {
  const state = monthSales();
  localStorage.setItem(`flujoCaja.pendingSales.${executiveMonth}.v1`, JSON.stringify(Object.fromEntries(state.rows.map((row) => [row.day, row]))));
  localStorage.setItem(`flujoCaja.salesPlan.${executiveMonth}.v1`, JSON.stringify({
    payments: Object.fromEntries(paymentCategories.map((category, index) => [category, state.payments[index]])),
    paymentNames: state.paymentNames,
    paymentExpressions: state.paymentExpressions,
    targets: Object.fromEntries(state.rows.map((row, index) => [row.day, state.targets[index]])),
    variations: Object.fromEntries(state.rows.map((row, index) => [row.day, state.variations[index]])),
    projections: Object.fromEntries(state.rows.map((row, index) => [row.day, projectedSale(state.targets[index], state.variations[index])])),
  }));
  window.ExecutiveSync?.record();
}
function planningTotals(month = executiveMonth) {
  const state = monthSales(month);
  return {
    pending: state.rows.reduce((sum, row) => sum + (row.cashPending ? row.cash : 0) + (row.cardPending ? cardAmount(row) : 0), 0),
    payments: state.payments.reduce((sum, amount) => sum + amount, 0),
    projected: state.targets.reduce((sum, target, index) => sum + (state.rows[index].total > 0 ? 0 : projectedSplit(projectedSale(target, state.variations[index])).net), 0),
  };
}
function dateLabel(day) {
  const { shortName, year } = monthYear(executiveMonth);
  const index = monthIndex(shortName);
  return `${["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"][new Date(year, index, day).getDay()]} ${day}/${index + 1}`;
}

function cardAmount(row) {
  return Math.round(Math.max(0, row.total - row.cash) * 0.97);
}

function updatePendingSales() {
  const pendingSales = monthSales().rows;
  const plan = planningTotals();
  pendingBalance = plan.pending;
  document.getElementById("planningSection").hidden = false;
  document.getElementById("pendingPaymentsBalance").value = money.format(plan.payments);
  document.getElementById("projectedSalesBalance").value = money.format(plan.projected);
  renderPendingBalanceInput();
  renderExecutive();
  const totals = pendingSales.reduce((sum, row) => ({ total: sum.total + row.total, cash: sum.cash + row.cash, card: sum.card + cardAmount(row) }), { total: 0, cash: 0, card: 0 });
  document.getElementById("pendingSalesTotals").innerHTML = `<tr><th>Total</th><td class="numeric">${money.format(totals.total)}</td><td class="numeric">${money.format(totals.cash)}</td><td class="numeric">${money.format(totals.card)}</td><td colspan="2" class="numeric">Pendiente: ${money.format(pendingBalance)}</td></tr>`;
  document.getElementById("paymentsTotal").textContent = money.format(plan.payments);
  document.getElementById("projectionsTotal").textContent = money.format(plan.projected);
}

function renderPendingSales() {
  const state = monthSales();
  const pendingSales = state.rows;
  document.getElementById("pendingSalesHeading").textContent = `Ventas por ingresar · ${monthLong(executiveMonth)}`;
  document.querySelector(".pending-sales-table").setAttribute("aria-label", `Ventas por ingresar ${monthLong(executiveMonth)}`);
  document.getElementById("pendingSalesRows").innerHTML = pendingSales.map((row) => {
    const label = dateLabel(row.day);
    return `<tr data-day="${row.day}"><th scope="row">${label}</th><td><input data-field="total" inputmode="numeric" type="text" value="${row.total ? number.format(row.total) : ""}" aria-label="Venta total ${label}"></td><td><input data-field="cash" inputmode="numeric" type="text" value="${row.cash ? number.format(row.cash) : ""}" aria-label="Venta en efectivo ${label}"></td><td class="numeric" data-card>${money.format(cardAmount(row))}</td><td class="pending-check"><input type="checkbox" data-field="cashPending" ${row.cashPending ? "checked" : ""} aria-label="Efectivo pendiente ${label}"></td><td class="pending-check"><input type="checkbox" data-field="cardPending" ${row.cardPending ? "checked" : ""} aria-label="Transbank pendiente ${label}"></td></tr>`;
  }).join("");
  document.getElementById("paymentsRows").innerHTML = paymentCategories.map((category, index) => `<tr><th scope="row">${index < 2 ? category : `<input type="text" data-payment-name="${index}" value="${escapeHtml(state.paymentNames[index])}" aria-label="Nombre ${category}">`}</th><td><input class="payment-expression" type="text" inputmode="text" data-payment="${index}" value="${escapeHtml(state.paymentExpressions[index])}" aria-label="Pago pendiente ${category}" aria-invalid="${paymentSum(state.paymentExpressions[index]) === null}"></td><td class="numeric" data-payment-value>${money.format(state.payments[index])}</td></tr>`).join("");
  document.getElementById("projectionsRows").innerHTML = pendingSales.map((row, index) => `<tr data-projection-row="${row.day}"><th scope="row">${dateLabel(row.day)}</th><td><input type="text" inputmode="numeric" data-target="${index}" value="${state.targets[index] ? number.format(state.targets[index]) : ""}" aria-label="Venta meta ${dateLabel(row.day)}"></td><td><input class="variation-input" type="text" inputmode="decimal" data-variation="${index}" value="${number.format(state.variations[index])}%" aria-label="Variación porcentual ${dateLabel(row.day)}"></td><td class="numeric" data-projection-total></td><td class="numeric" data-projection-cash></td><td class="numeric" data-projection-card></td><td class="numeric" data-projection-value></td></tr>`).join("");
  pendingSales.forEach((row, index) => renderProjectionRow(row.day, index));
  updatePendingSales();
}

function value(label, month) {
  return rowByLabel.get(label)?.values?.[month] ?? 0;
}

function monthLong(month) {
  const [shortName, yy] = month.split("-");
  return `${MONTH_NAMES[shortName] ?? shortName} 20${yy}`;
}

function columnLabel(item) {
  return data.months.includes(item) ? monthLong(item) : item;
}

function signed(value) {
  if (!value) return "$0";
  return `${value > 0 ? "+" : "−"}${money.format(Math.abs(value))}`;
}

function tone(value) {
  if (value > 0) return "positive";
  if (value < 0) return "negative";
  return "neutral";
}

function setText(id, text) {
  document.getElementById(id).textContent = text;
}

function monthIndex(shortName) {
  return Object.keys(MONTH_NAMES).indexOf(shortName);
}

function monthYear(month) {
  const [shortName, yy] = month.split("-");
  return { shortName, year: 2000 + Number(yy) };
}

function previousMonthKey(month) {
  const { shortName, year } = monthYear(month);
  const index = monthIndex(shortName);
  const previousIndex = index === 0 ? 11 : index - 1;
  const previousYear = index === 0 ? year - 1 : year;
  const previousShortName = Object.keys(MONTH_NAMES)[previousIndex];
  return `${previousShortName}-${String(previousYear).slice(-2)}`;
}

function previousMonthOf(month) {
  const index = data.months.indexOf(month);
  return data.months[Math.max(0, index - 1)] ?? month;
}

function monthKeyForYear(month, year) {
  const [shortName] = month.split("-");
  return `${shortName}-${String(year).slice(-2)}`;
}

function executiveMonthName(month) {
  const [shortName, year] = month.split("-");
  const name = MONTH_NAMES[shortName] ?? shortName;
  return year === "26" ? name : `${name} 20${year}`;
}

function executiveMonthOptions() {
  const currentYear = Number(new Intl.DateTimeFormat("en", { timeZone: "America/Santiago", year: "numeric" }).format(new Date()));
  const lastYear = Math.max(2026, currentYear, monthYear(data.activeMonth).year, ...data.months.map(month => monthYear(month).year));
  return Array.from({ length: lastYear - 2026 + 1 }, (_, index) => 2026 + index)
    .flatMap((year) => Object.keys(MONTH_NAMES).map((shortName) => `${shortName}-${String(year).slice(-2)}`));
}

function executiveValue(label, year, month) {
  const key = monthKeyForYear(month, year);
  return value(label, key);
}

function formatExecutiveNumber(value) {
  if (value == null) return "—";
  if (!value) return "0";
  return Math.round(value / 1000).toLocaleString("es-CL");
}

function parseAmount(value) {
  const normalized = String(value).replace(/[^\d-]/g, "");
  return Number(normalized || 0);
}

function renderExecutiveMonthOptions() {
  const select = document.getElementById("executiveMonthSelect");
  const options = executiveMonthOptions();
  if (!options.includes(executiveMonth)) executiveMonth = data.activeMonth;
  select.innerHTML = options.map((month) => `<option value="${month}">${executiveMonthName(month)}</option>`).join("");
  select.value = executiveMonth;
}

function renderPendingBalanceInput() {
  document.getElementById("pendingBalanceInput").value = money.format(pendingBalance + planningTotals().projected);
}

function renderExecutive(month = executiveMonth) {
  const baseRow = "Saldo acumulado teórico";
  const yearValues = executiveYears.reduce((acc, year) => {
    const yearMonth = monthKeyForYear(month, year);
    const yearPrevious = previousMonthKey(yearMonth);
    const inicio = data.months.includes(yearPrevious) ? value(baseRow, yearPrevious) : null;
    const terminoBase = data.months.includes(yearMonth) ? executiveValue(baseRow, year, month) : null;
    const plan = planningTotals(month);
    const termino = terminoBase == null ? null : year === 2026 ? terminoBase + plan.pending + plan.projected - plan.payments : terminoBase;
    acc[year] = {
      inicio,
      diferencial: termino == null || inicio == null ? null : termino - inicio,
      termino,
    };
    return acc;
  }, {});
  const difference = (a, b) => a == null || b == null ? null : a - b;
  const rowDefinitions = [
    ["2024", yearValues[2024]],
    ["2025", yearValues[2025]],
    ["2026", yearValues[2026]],
    ["26/25", {
      inicio: difference(yearValues[2026].inicio, yearValues[2025].inicio),
      diferencial: difference(yearValues[2026].diferencial, yearValues[2025].diferencial),
      termino: difference(yearValues[2026].termino, yearValues[2025].termino),
    }],
    ["26/24", {
      inicio: difference(yearValues[2026].inicio, yearValues[2024].inicio),
      diferencial: difference(yearValues[2026].diferencial, yearValues[2024].diferencial),
      termino: difference(yearValues[2026].termino, yearValues[2024].termino),
    }],
  ];

  document.getElementById("executiveRows").innerHTML = rowDefinitions.map(([label, values]) => {
    return `
      <tr>
        <th>${label}</th>
        <td class="numeric ${tone(values.inicio)}">${formatExecutiveNumber(values.inicio)}</td>
        <td class="numeric ${tone(values.diferencial)}">${formatExecutiveNumber(values.diferencial)}</td>
        <td class="numeric ${tone(values.termino)}">${formatExecutiveNumber(values.termino)}</td>
      </tr>
    `;
  }).join("");
}

function rowClass(row) {
  if (row.kind === "section") return "section-row";
  if (totalLabels.has(row.label)) return ["Resultado mensual", "Saldo banco real"].includes(row.label) ? "total-row major-row" : "total-row";
  if (incomeLabels.has(row.label)) return "income-row";
  return "expense-row";
}

function formatCell(row, month) {
  const val = month === "Últimos 12 meses" ? row.last12 : row.values?.[month] ?? 0;
  if (!val) return "";
  return money.format(val);
}

function renderMatrix(month) {
  const rows = data.rows;

  const header = `
    <thead>
      <tr>
        <th class="sticky concept-head">Concepto</th>
        ${data.matrixMonths.map((item) => `<th class="${item === month ? "selected-month" : ""}">${columnLabel(item)}</th>`).join("")}
      </tr>
    </thead>
  `;
  const body = rows.map((row) => `
    <tr class="${rowClass(row)}">
      <td class="sticky concept-cell">${row.label}</td>
      ${data.matrixMonths.map((item) => `<td class="numeric ${item === month ? "selected-month" : ""}">${formatCell(row, item)}</td>`).join("")}
    </tr>
  `).join("");
  document.getElementById("cashMatrix").innerHTML = `${header}<tbody>${body || `<tr><td class="empty-state">Sin resultados</td></tr>`}</tbody>`;
}

function scrollMatrixToCurrentMonth() {
  const wrapper = document.getElementById("sheetWrap");
  requestAnimationFrame(() => {
    wrapper.scrollLeft = wrapper.scrollWidth;
  });
}

function render() {
  renderExecutive(executiveMonth);
  renderMatrix(currentMonth);
  scrollMatrixToCurrentMonth();
}

function setView(view) {
  const executive = view === "executive";
  const bank = view === "bank";
  document.getElementById("executiveView").hidden = !executive;
  document.getElementById("matrixView").hidden = view !== "matrix";
  document.getElementById("bankView").hidden = !bank;
  document.getElementById("executiveViewButton").classList.toggle("active", executive);
  document.getElementById("matrixViewButton").classList.toggle("active", view === "matrix");
  document.getElementById("bankViewButton").classList.toggle("active", bank);
  if (view === "matrix") scrollMatrixToCurrentMonth();
}
window.applyBancoFlow = next => {
  data.rows = next.rows;
  data.months = next.months;
  data.matrixMonths = next.matrixMonths;
  rowByLabel.clear();
  data.rows.forEach(row => rowByLabel.set(row.label,row));
  renderExecutiveMonthOptions();
  render();
};

setText("subtitle", `${monthLong(data.months[0])} a ${monthLong(data.months[data.months.length - 1])} · ${data.rows.length} filas · ${data.sourceName}`);
setText("updatedAt", `Actualizado ${data.generatedAt}`);
renderExecutiveMonthOptions();
renderPendingSales();
renderPendingBalanceInput();
render();
setView("matrix");

document.getElementById("executiveViewButton").addEventListener("click", () => setView("executive"));
document.getElementById("matrixViewButton").addEventListener("click", () => setView("matrix"));
document.getElementById("bankViewButton").addEventListener("click", () => setView("bank"));
document.getElementById("executiveMonthSelect").addEventListener("change", (event) => {
  executiveMonth = event.target.value;
  localStorage.setItem(EXECUTIVE_MONTH_KEY, executiveMonth);
  window.ExecutiveSync?.record();
  renderPendingSales();
  render();
});
function editPendingSale(event) {
  const field = event.target.dataset.field;
  if (!field) return;
  const tr = event.target.closest("tr");
  const row = monthSales().rows.find((item) => item.day === Number(tr.dataset.day));
  row[field] = event.target.type === "checkbox" ? event.target.checked : Math.max(0, parseAmount(event.target.value));
  tr.querySelector("[data-card]").textContent = money.format(cardAmount(row));
  const cashInput = tr.querySelector('[data-field="cash"]');
  cashInput.setCustomValidity(row.cash > row.total ? "El efectivo supera la venta total" : "");
  if (event.type === "change" && event.target.type !== "checkbox") event.target.value = number.format(row[field]);
  saveMonthSales();
  renderProjectionRow(row.day, row.day - 1);
  updatePendingSales();
}
document.getElementById("pendingSalesRows").addEventListener("input", editPendingSale);
document.getElementById("pendingSalesRows").addEventListener("change", editPendingSale);
function editPlan(event) {
  const input = event.target;
  if (input.dataset.paymentName != null) {
    monthSales().paymentNames[Number(input.dataset.paymentName)] = input.value;
    saveMonthSales();
    return;
  }
  if (input.dataset.payment == null && input.dataset.target == null && input.dataset.variation == null) return;
  const state = monthSales();
  if (input.dataset.payment != null) {
    const index = Number(input.dataset.payment);
    const amount = paymentSum(input.value);
    state.paymentExpressions[index] = input.value;
    input.setAttribute("aria-invalid", String(amount === null));
    input.setCustomValidity(amount === null ? "Ingresa montos enteros separados por +" : "");
    if (amount !== null) state.payments[index] = amount;
    input.closest("tr").querySelector("[data-payment-value]").textContent = money.format(state.payments[index]);
  }
  else {
    const isVariation = input.dataset.variation != null;
    const index = Number(isVariation ? input.dataset.variation : input.dataset.target);
    const amount = isVariation ? Number(input.value.replace(/%/g, "").replace(/\s/g, "").replace(",", ".")) : positiveAmount(parseAmount(input.value));
    if (!Number.isFinite(amount) || (isVariation && amount < -100)) {
      input.setCustomValidity("Ingresa un porcentaje válido, mayor o igual a -100%");
      return;
    }
    input.setCustomValidity("");
    if (isVariation) state.variations[index] = amount;
    else state.targets[index] = amount;
    renderProjectionRow(state.rows[index].day, index);
    if (event.type === "change") input.value = number.format(amount) + (isVariation ? "%" : "");
  }
  saveMonthSales();
  updatePendingSales();
}
function renderProjectionRow(day, index) {
  const state = monthSales();
  const projected = projectedSale(state.targets[index], state.variations[index]);
  const split = projectedSplit(projected);
  const tr = document.querySelector(`[data-projection-row="${day}"]`);
  tr.querySelector("[data-projection-total]").textContent = money.format(projected);
  tr.querySelector("[data-projection-cash]").textContent = money.format(split.cash);
  tr.querySelector("[data-projection-card]").textContent = money.format(split.cardGross);
  tr.querySelector("[data-projection-value]").textContent = money.format(state.rows[index].total > 0 ? 0 : split.net);
}
for (const id of ["paymentsRows", "projectionsRows"]) {
  document.getElementById(id).addEventListener("input", editPlan);
  document.getElementById(id).addEventListener("change", editPlan);
}

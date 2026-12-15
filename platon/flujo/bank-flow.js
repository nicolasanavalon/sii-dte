export function bankMonthKey(iso) {
  const names = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
  return `${names[Number(iso.slice(5,7)) - 1]}-${iso.slice(2,4)}`;
}
export function applyBankTotals(base, totals, state) {
  const next = structuredClone(base);
  const rows = new Map(next.rows.map(row => [row.label, row]));
  const incomes = new Set(["Ventas en efectivo","Ventas Transbank","Otros ingresos","Aporte socios"]);
  const additions = new Map();
  for (const total of totals) {
    if (!rows.has(total.variable) || rows.get(total.variable).kind !== "line") continue;
    const month = bankMonthKey(total.mes);
    if (!next.months.includes(month)) next.months.push(month);
    const delta = (incomes.has(total.variable) ? 1 : -1) * (total.abonos - total.cargos);
    const row = rows.get(total.variable);
    row.values[month] = (row.values[month] || 0) + delta;
    additions.set(month, (additions.get(month) || 0) + total.abonos - total.cargos);
  }
  const order = month => Number(month.slice(-2)) * 12 + ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"].indexOf(month.slice(0,3));
  next.months.sort((a,b) => order(a) - order(b));
  next.matrixMonths = [...next.months, ...base.matrixMonths.filter(m => !base.months.includes(m))];
  let cumulativeDelta = 0;
  const affected = new Set();
  for (const month of next.months) {
    const sum = predicate => next.rows.filter(predicate).reduce((s,row) => s + (row.values[month] || 0),0);
    if (additions.has(month)) {
      rows.get("Total ingresos").values[month] = sum(row => row.kind === "line" && incomes.has(row.label));
      rows.get("Total egresos operacionales").values[month] = -sum(row => row.kind === "line" && row.row >= 13 && row.row <= 35);
      rows.get("Total financiamiento e inversión").values[month] = -sum(row => row.kind === "line" && row.row >= 39 && row.row <= 42);
      rows.get("Resultado mensual").values[month] = ["Total ingresos","Total egresos operacionales","Total financiamiento e inversión"].reduce((s,label)=>s+(rows.get(label).values[month]||0),0);
    }
    cumulativeDelta += additions.get(month) || 0;
    if (cumulativeDelta || additions.has(month)) {
      affected.add(month);
      const original = rows.get("Saldo acumulado teórico").values[month];
      const previous = next.months[next.months.indexOf(month)-1];
      rows.get("Saldo acumulado teórico").values[month] = original != null ? original + cumulativeDelta : (rows.get("Saldo acumulado teórico").values[previous] || 0) + (rows.get("Resultado mensual").values[month] || 0);
    }
  }
  if (state && Number.isSafeInteger(state.saldo_contable)) {
    const month = bankMonthKey(state.actualizado.slice(0,7));
    if (next.months.includes(month)) { rows.get("Saldo banco real").values[month] = state.saldo_contable; affected.add(month); }
    if (Number.isSafeInteger(state.ultimo_monto) && state.ultimo_mes && rows.has("Último dato cargado")) {
      const mesUltimo = bankMonthKey(state.ultimo_mes);
      if (next.months.includes(mesUltimo)) rows.get("Último dato cargado").values[mesUltimo] = state.ultimo_monto;
    }
  }
  for (const month of next.months) {
    if (affected.has(month)) rows.get("Diferencia banco - teórico").values[month] = (rows.get("Saldo banco real").values[month] || 0) - (rows.get("Saldo acumulado teórico").values[month] || 0);
  }
  return next;
}

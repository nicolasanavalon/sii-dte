import { applyBankTotals } from './bank-flow.js';
import { initBankPhotos } from './bank-photos.js';

const base = structuredClone(window.FLUJO_CAJA_DATA);
const fmt = new Intl.NumberFormat('es-CL',{style:'currency',currency:'CLP',maximumFractionDigits:0});
const monthFmt = new Intl.DateTimeFormat('es-CL',{month:'long',year:'numeric',timeZone:'UTC'});
const dateFmt = new Intl.DateTimeFormat('es-CL',{dateStyle:'short',timeStyle:'short',timeZone:'America/Santiago'});
const el = id => document.getElementById(id);
const escape = text => String(text).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const monthLabel = month => monthFmt.format(new Date(`${month}-01T00:00:00Z`));
const normalize = description => description.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase('es-CL');
let snapshot = {movimientos:[],totales:[],variables:[],estado:null,canEdit:false,pendientes:0,registrados:0};
const selectedIds=new Set();
let pageRows=[];
let page = 0, loading = false, saving = false;
const pageSize = 100;
async function api(path,method='GET',body,timeout=25000) {
  const headers = {};
  const pin = localStorage.getItem('flujoCaja.editPin.v1');
  if(pin) headers['X-Edit-Pin']=pin;
  if(body) headers['Content-Type']='application/json';
  const response = await fetch(path,{method,headers,body:body?JSON.stringify(body):undefined,cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(timeout)});
  let result;try {result=await response.json();} catch {throw new Error(`HTTP ${response.status}`);}
  if(!response.ok) throw new Error(result.error||`HTTP ${response.status}`);
  return result;
}
function message(id,text,error=false) {el(id).textContent=text;el(id).dataset.error=String(error);}
function adjacentMonths(fecha) {
  const d = new Date(`${fecha.slice(0,7)}-01T00:00:00Z`);
  return [-1,0,1].map(i=>new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+i,1)).toISOString().slice(0,7));
}
function optionsForMonth(fecha,mes) {
  const months = adjacentMonths(fecha);
  if(!months.includes(mes)) months.push(mes);
  return months.sort().map(m=>`<option value="${m}" ${m===mes?'selected':''}>${escape(monthLabel(m))}</option>`).join('');
}
function render() {
  const state=snapshot.estado;
  el('bankAvailable').textContent=Number.isSafeInteger(state?.saldo_disponible)?fmt.format(state.saldo_disponible):'—';
  el('bankAccounting').textContent=Number.isSafeInteger(state?.saldo_contable)?fmt.format(state.saldo_contable):'—';
  el('bankUpdated').textContent=state?dateFmt.format(new Date(state.actualizado)):'Sin datos recibidos';
  el('bankAvailableAt').textContent=state?.actualizado?`Según el banco al ${dateFmt.format(new Date(state.actualizado))}`:'';
  el('bankEdit').hidden=snapshot.canEdit;
  el('bankUpload').disabled=!snapshot.canEdit||el('bankUpload').dataset.busy==='true';
  el('bankCutoffLabel').textContent=(snapshot.fecha_corte?snapshot.fecha_corte.slice(5).split('-').reverse().join('/'):'—')+(snapshot.corte_detalle?` · ${snapshot.corte_detalle}`:'');
  el('bankCutoff').value=snapshot.fecha_corte||'';
  el('bankCutoff').disabled=!snapshot.canEdit||saving;
  const filter=el('bankMonthFilter').value;
  const months=[...new Set(snapshot.movimientos.map(row=>row.mes))].sort().reverse();
  el('bankMonthFilter').innerHTML='<option value="">Todos los meses</option>'+months.map(m=>`<option value="${m}">${escape(monthLabel(m))}</option>`).join('');
  el('bankMonthFilter').value=months.includes(filter)?filter:'';
  const selected=el('bankMonthFilter').value;
  const showAll=el('bankShowAll').checked;
  const rows=snapshot.movimientos.filter(row=>(!selected||row.mes===selected)&&(showAll||row.pendiente));
  for(const id of selectedIds)if(!snapshot.movimientos.some(row=>row.id===id&&!row.registrado))selectedIds.delete(id);
  page=Math.min(page,Math.max(0,Math.ceil(rows.length/pageSize)-1));
  pageRows=rows.slice(page*pageSize,(page+1)*pageSize);
  el('bankRows').innerHTML=pageRows.map(row=>{
    const suggestion=row.sugerida||null;
    const shown=row.variable||suggestion||'';
    const variableOptions=[{value:'',label:'Sin asignar'},...snapshot.variables.map(value=>({value,label:value})),{value:'No considerar',label:'No considerar'}];
    const disabled=!snapshot.canEdit||saving?'disabled':'';
    const association=row.asociado?`${row.asociado.fecha.split('-').reverse().join('/')} · ${row.asociado.descripcion} · ${fmt.format(row.asociado.cargo||row.asociado.abono)} · ${row.asociado.variable} (${row.asociado.id})`:row.motivo==='corte'?`Incluido hasta el corte ${el('bankCutoffLabel').textContent}`:row.motivo==='manual'?'Marcado manualmente':'';
    return `<tr data-bank-id="${escape(row.id)}" class="${row.registrado?'bank-registered':''}"><td><input data-bank-select type="checkbox" aria-label="Seleccionar ${escape(row.descripcion)}" ${selectedIds.has(row.id)?'checked':''} ${row.registrado?'disabled':disabled}></td><td>${escape(row.fecha.split('-').reverse().join('/'))}</td><td class="bank-description">${escape(row.descripcion)}<small>${escape([row.canal,row.documento].filter(Boolean).join(' · '))}</small></td><td class="numeric ${row.abono?'positive':''}">${row.abono?'+'+fmt.format(row.abono):'−'+fmt.format(row.cargo)}</td><td class="bank-review"><label><input data-bank-registered type="checkbox" aria-label="Ya registrado: ${escape(row.descripcion)}" ${row.registrado?'checked':''} ${disabled}>Ya registrado</label>${!row.registrado?`<span>${row.pendiente?(row.variable||suggestion?'Listo para cargar':'Sin asignar'):row.variable==='No considerar'?'No considerar':'Cargado'}</span>`:''}<small>${escape(association)}</small></td><td><select data-bank-field="variable" aria-label="Variable de ${escape(row.descripcion)}" ${disabled}>${variableOptions.map(o=>`<option value="${escape(o.value)}" ${shown===o.value?'selected':''}>${escape(o.label)}</option>`).join('')}</select>${suggestion?'<small class="bank-sugerida">Sugerida</small>':''}</td><td><select data-bank-field="mes" aria-label="Mes de ${escape(row.descripcion)}" ${disabled}>${optionsForMonth(row.fecha,row.mes)}</select></td></tr>`;
  }).join('')||`<tr><td colspan="7" class="empty-state">${snapshot.movimientos.length?(showAll?'No hay movimientos con estos filtros':'No hay movimientos pendientes'):'Sin movimientos recibidos'}</td></tr>`;
  const listos=snapshot.movimientos.filter(row=>row.pendiente&&(row.variable||row.sugerida));
  el('bankLoadAll').textContent=`Cargar movimientos (${listos.length})`;
  el('bankLoadAll').disabled=!snapshot.canEdit||saving||!listos.length;
  el('bankCount').textContent=`${snapshot.pendientes} ${snapshot.pendientes===1?'pendiente':'pendientes'} · ${rows.length} ${rows.length===1?'visible':'visibles'}`;
  renderSelection();
  el('bankPage').textContent=`${rows.length?page+1:0} / ${Math.ceil(rows.length/pageSize)}`;
  el('bankPrevious').disabled=page===0;el('bankNext').disabled=(page+1)*pageSize>=rows.length;
  const totals=snapshot.totales.filter(row=>!selected||row.mes===selected);
  el('bankTotals').innerHTML=totals.map(row=>`<tr><td>${escape(monthLabel(row.mes))}</td><th scope="row">${escape(row.variable)}</th><td class="numeric">${fmt.format(row.cargos)}</td><td class="numeric">${fmt.format(row.abonos)}</td><td class="numeric">${fmt.format(row.abonos-row.cargos)}</td></tr>`).join('')||'<tr><td colspan="5" class="empty-state">Sin movimientos clasificados</td></tr>';
}
function renderSelection() {
  el('bankSelectedCount').textContent=`${selectedIds.size} seleccionados`;
  el('bankAssignSelected').disabled=!snapshot.canEdit||saving||!selectedIds.size;
  const eligible=pageRows.filter(row=>!row.registrado);
  el('bankSelectPage').checked=eligible.length>0&&eligible.every(row=>selectedIds.has(row.id));
  el('bankSelectPage').indeterminate=eligible.some(row=>selectedIds.has(row.id))&&!el('bankSelectPage').checked;
  el('bankSelectPage').disabled=!snapshot.canEdit||saving||!eligible.length;
}
async function load(force=false) {
  if(loading||saving||trabajando)return;
  loading=true;
  try {
    snapshot=await api('/api/banco');
    window.applyBancoFlow(applyBankTotals(base,snapshot.totales,snapshot.estado));
    const active=document.activeElement;
    if(force||!el('bankRows').contains(active))render();
    message('bankSaveStatus',snapshot.canEdit?'Guardado en la nube':'Solo lectura');
  } catch(error) {message('bankSaveStatus',error.message,true);}
  finally {loading=false;}
}
async function save(id,fields) {
  return mutate({id,...fields});
}
// Los cambios se ven AL TIRO en la pantalla y se guardan por detrás, en orden y juntos (una sola escritura para
// varios cambios seguidos). Antes cada cambio bloqueaba todo hasta que GitHub respondía.
let cola=[],trabajando=false;
function aplicarLocal(body){
  if(body.cargar||'fecha_corte' in body)return;
  const ids=new Set(body.ids||[body.id]);
  for(const row of snapshot.movimientos){
    if(!ids.has(row.id))continue;
    if('variable' in body){row.variable=body.variable||null;row.sugerida=null;}
    if('mes' in body)row.mes=body.mes;
    if('registrado' in body){row.registrado=!!body.registrado;row.registrado_manual=!!body.registrado;if(row.registrado)row.pendiente=false;}
    if(body.por_cargar===true){row.por_cargar=true;}
  }
}
function mutate(body) {
  return new Promise(resolve=>{
    aplicarLocal(body);
    cola.push({body,resolve});
    if(!body.cargar)render();
    message('bankSaveStatus','Guardando…');
    procesar();
  });
}
async function procesar(){
  if(trabajando)return;
  trabajando=true;
  let error=null;
  while(cola.length){
    const lote=cola.splice(0);
    try{await api('/api/banco','PATCH',lote.length===1?lote[0].body:{lote:lote.map(x=>x.body)});lote.forEach(x=>x.resolve(true));}
    catch(e){error=e;lote.forEach(x=>x.resolve(false));}
  }
  trabajando=false;
  await load(false);
  if(error)message('bankSaveStatus',`No se guardó: ${error.message}`,true);
}
el('bankRows').addEventListener('change',event=>{
  if(event.target.matches('[data-bank-select]')){
    const id=event.target.closest('tr').dataset.bankId;
    if(event.target.checked)selectedIds.add(id);else selectedIds.delete(id);renderSelection();return;
  }
  if(event.target.matches('[data-bank-registered]')){save(event.target.closest('tr').dataset.bankId,{registrado:event.target.checked});return;}
  const field=event.target.dataset.bankField;if(!field)return;
  const id=event.target.closest('tr').dataset.bankId;
  const row=snapshot.movimientos.find(r=>r.id===id);
  const body={[field]:field==='variable'?(event.target.value||null):event.target.value};
  if(row?.pendiente){body.por_cargar=true;if(field==='mes'&&!row.variable&&row.sugerida)body.variable=row.sugerida;}
  save(id,body);
});
el('bankLoadAll').addEventListener('click',async()=>{
  const listos=snapshot.movimientos.filter(row=>row.pendiente&&(row.variable||row.sugerida));
  if(!listos.length)return;
  const sinVariable=snapshot.movimientos.filter(row=>row.pendiente&&!row.variable&&!row.sugerida).length;
  if(!confirm(`¿Cargar ${listos.length} ${listos.length===1?'movimiento':'movimientos'} al flujo?`+(sinVariable?`\n\n${sinVariable} sin variable se quedan en la lista.`:'')))return;
  const ok=await mutate({cargar:listos.map(row=>({id:row.id,variable:row.variable||row.sugerida,mes:row.mes}))});
  if(ok)message('bankSaveStatus',`${listos.length} ${listos.length===1?'movimiento cargado':'movimientos cargados'} al flujo`);
});
el('bankMonthFilter').addEventListener('change',()=>{page=0;render();});
el('bankShowAll').addEventListener('change',()=>{page=0;render();});
el('bankCutoff').addEventListener('change',()=>{if(el('bankCutoff').value)mutate({fecha_corte:el('bankCutoff').value});});
el('bankSelectPage').addEventListener('change',event=>{for(const row of pageRows.filter(row=>!row.registrado)){if(event.target.checked)selectedIds.add(row.id);else selectedIds.delete(row.id);}render();});
el('bankAssignSelected').addEventListener('click',()=>{
  const selected=snapshot.movimientos.filter(row=>selectedIds.has(row.id));
  if(!selected.length)return;
  const common=adjacentMonths(selected[0].fecha).filter(month=>selected.every(row=>adjacentMonths(row.fecha).includes(month)));
  el('bankBulkCount').textContent=`${selected.length} movimientos seleccionados`;
  el('bankBulkVariable').innerHTML='<option value="">Elegir variable</option>'+[...snapshot.variables,'No considerar'].map(value=>`<option value="${escape(value)}">${escape(value)}</option>`).join('');
  el('bankBulkMonth').innerHTML=common.map(month=>`<option value="${month}">${escape(monthLabel(month))}</option>`).join('');
  if(common.includes(selected[0].mes))el('bankBulkMonth').value=selected[0].mes;
  el('bankBulkError').textContent=common.length?'':'Los seleccionados no tienen un mes válido en común.';
  el('bankBulkSubmit').disabled=!common.length;
  el('bankBulkDialog').showModal();
});
el('bankBulkCancel').addEventListener('click',()=>el('bankBulkDialog').close());
el('bankBulkForm').addEventListener('submit',async event=>{
  event.preventDefault();
  const variable=el('bankBulkVariable').value,mes=el('bankBulkMonth').value;
  if(!variable||!mes)return;
  el('bankBulkSubmit').disabled=true;
  const ok=await mutate({ids:[...selectedIds],variable,mes,por_cargar:true});
  if(ok){selectedIds.clear();el('bankBulkDialog').close();render();}else{el('bankBulkSubmit').disabled=false;el('bankBulkError').textContent=el('bankSaveStatus').textContent;}
});
el('bankPrevious').addEventListener('click',()=>{page--;render();});
el('bankNext').addEventListener('click',()=>{page++;render();});
el('bankEdit').addEventListener('click',()=>{el('bankPinInput').value='';el('bankPinError').textContent='';el('bankPinDialog').showModal();});
el('bankPinCancel').addEventListener('click',()=>el('bankPinDialog').close());
el('bankPinForm').addEventListener('submit',async event=>{
  event.preventDefault();
  const pin=el('bankPinInput').value.trim();if(!pin)return;
  const previous=localStorage.getItem('flujoCaja.editPin.v1');
  localStorage.setItem('flujoCaja.editPin.v1',pin);
  try {
    const result=await api('/api/banco');
    if(!result.canEdit)throw new Error('PIN incorrecto');
    el('bankPinDialog').close();await load(true);window.ExecutiveSync.sync();
  } catch(error) {
    if(previous)localStorage.setItem('flujoCaja.editPin.v1',previous);else localStorage.removeItem('flujoCaja.editPin.v1');
    el('bankPinError').textContent=error.message;
  }
});
initBankPhotos({api,reload:()=>load(true),getSnapshot:()=>snapshot});
el('bankViewButton').addEventListener('click',()=>load(true));
window.addEventListener('focus',()=>load());
window.addEventListener('online',()=>load());
setInterval(()=>{if(!document.hidden)load();},15000);
load();

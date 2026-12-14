import {photoMatch,photoBalanceErrors,photoCoalesce} from './photo-core.js';
import {readBankPhotosLocal} from './bank-ocr.js';

export function initBankPhotos({api,reload,getSnapshot}){
  const el=id=>document.getElementById(id),dialog=el('bankPhotoDialog');
  const fmt=new Intl.NumberFormat('es-CL',{style:'currency',currency:'CLP',maximumFractionDigits:0});
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let draft=null,busy=false,backupId=null,sourceUrls=[];
  function clearSources(){for(const url of sourceUrls)URL.revokeObjectURL(url);sourceUrls=[];el('bankPhotoSources').replaceChildren();}
  const status=(text,error=false)=>{el('bankPhotoStatus').textContent=text;el('bankPhotoStatus').dataset.error=String(error);};
  const setBusy=value=>{busy=value;el('bankUpload').dataset.busy=String(value);el('bankUpload').disabled=value||!getSnapshot().canEdit;};
  const number=value=>value.trim()===''?null:Number(value);
  const sorted=()=>draft.movimientos.sort((a,b)=>String(b.fecha||'').localeCompare(a.fecha||''));
  function updateChecks(){
    const rows=photoMatch(sorted(),getSnapshot().movimientos),errors=photoBalanceErrors(rows);
    let invalid=0,old=0;
    for(const row of rows){
      const tr=el('bankPhotoRows').querySelector(`[data-photo-key="${row.clave}"]`);if(!tr)continue;
      const valid=/^20\d{2}-\d{2}-\d{2}$/.test(row.fecha||'')&&new Date(`${row.fecha}T00:00:00Z`).toISOString().slice(0,10)===row.fecha&&row.descripcion.trim()&&Number.isSafeInteger(row.monto)&&row.monto>0&&['cargo','abono'].includes(row.tipo)&&(row.saldo===null||Number.isSafeInteger(row.saldo));
      if(!valid)invalid++;
      if(row.ya_estaba)old++;
      tr.classList.toggle('photo-invalid',!valid||errors.has(row.clave));
      tr.classList.toggle('photo-existing',row.ya_estaba);
      tr.querySelector('[data-photo-state]').textContent=[row.ya_estaba?'Ya estaba':'Nuevo',!valid?'Completar datos':'',errors.has(row.clave)?`Saldo no cuadra: esperado ${fmt.format(errors.get(row.clave).esperado)}`:'',row.nota].filter(Boolean).join(' · ');
    }
    el('bankPhotoCount').textContent=`${rows.length-old} nuevos · ${old} ya estaban · ${draft.repetidos_fotos} repetidos entre fotos`;
    el('bankPhotoAcknowledgeLabel').hidden=!errors.size&&!draft.lectura_local;
    const balanceInvalid=[el('bankPhotoAvailable'),el('bankPhotoAccounting')].some(input=>input.value!==''&&!Number.isSafeInteger(number(input.value)));
    const balanceChoiceRequired=draft.saldos.length>1&&el('bankPhotoBalanceChoice').value==='';
    el('bankPhotoConfirm').disabled=busy||invalid>0||balanceInvalid||balanceChoiceRequired||(!rows.length&&el('bankPhotoAvailable').value===''&&el('bankPhotoAccounting').value==='')||((errors.size>0||draft.lectura_local)&&!el('bankPhotoAcknowledge').checked);
  }
  function render(){
    el('bankPhotoRows').innerHTML=sorted().map(row=>`<tr data-photo-key="${esc(row.clave)}"><td><input data-photo-field="fecha" aria-label="Fecha del movimiento" type="date" value="${esc(row.fecha)}"></td><td><textarea data-photo-field="descripcion" aria-label="Descripción del movimiento" rows="2" maxlength="2000">${esc(row.descripcion)}</textarea><small>${row.fuentes.map(s=>`Foto ${s.foto+1}`).join(', ')}</small></td><td><select data-photo-field="tipo" aria-label="Tipo de movimiento"><option value="desconocido" ${row.tipo==='desconocido'?'selected':''}>Elegir</option><option value="cargo" ${row.tipo==='cargo'?'selected':''}>Cargo</option><option value="abono" ${row.tipo==='abono'?'selected':''}>Abono</option></select></td><td><input data-photo-field="monto" aria-label="Monto del movimiento" type="number" min="1" step="1" inputmode="numeric" value="${esc(row.monto)}"></td><td><input data-photo-field="saldo" aria-label="Saldo del movimiento" type="number" step="1" inputmode="numeric" value="${esc(row.saldo)}"></td><td data-photo-state></td><td><button data-photo-delete type="button" aria-label="Eliminar movimiento" title="Eliminar movimiento">Eliminar</button></td></tr>`).join('')||'<tr><td colspan="7">No se leyeron movimientos</td></tr>';
    updateChecks();
  }
  el('bankUpload').addEventListener('click',()=>{if(!busy)el('bankPhotoFiles').click();});
  el('bankPhotoFiles').addEventListener('change',async()=>{
    const files=[...el('bankPhotoFiles').files];el('bankPhotoFiles').value='';if(!files.length)return;
    if(files.length>12){status('Puedes cargar hasta 12 fotos por vez.',true);return;}
    setBusy(true);status('Preparando fotos…');
    try{
      const result=await readBankPhotosLocal(files,text=>status(text));
      draft={...result,id:crypto.randomUUID()};
      clearSources();
      for(const [index,file]of files.entries()){
        const url=URL.createObjectURL(file);sourceUrls.push(url);
        const link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener';
        const image=document.createElement('img');image.src=url;image.alt=`Foto ${index+1}`;
        const label=document.createElement('span');label.textContent=`Foto ${index+1}`;link.append(image,label);el('bankPhotoSources').append(link);
      }
      const balances=result.saldos||[];
      el('bankPhotoBalanceChoiceLabel').hidden=balances.length<2;
      el('bankPhotoBalanceChoice').innerHTML='<option value="">Elegir captura</option>'+balances.map((s,i)=>`<option value="${i}">Foto ${s.foto+1} · ${s.disponible===null?'—':fmt.format(s.disponible)}</option>`).join('');
      el('bankPhotoBalanceChoice').value=balances.length===1?'0':'';
      el('bankPhotoAvailable').value=balances.length===1?(balances[0].disponible??''):'';
      el('bankPhotoAccounting').value=balances.length===1?(balances[0].contable??''):'';
      el('bankPhotoLoadedAt').textContent=`Carga: ${new Intl.DateTimeFormat('es-CL',{dateStyle:'short',timeStyle:'short',timeZone:'America/Santiago'}).format(new Date(result.cargado))}`;
      el('bankPhotoError').textContent='';el('bankPhotoAcknowledge').checked=false;
      setBusy(false);render();dialog.showModal();status('Lectura lista. Pendiente de confirmación.');
    }catch(error){status(error.message,true);}
    finally{setBusy(false);}
  });
  el('bankPhotoRows').addEventListener('input',event=>{
    const field=event.target.dataset.photoField;if(!field||busy)return;
    const row=draft.movimientos.find(r=>r.clave===event.target.closest('tr').dataset.photoKey);
    row[field]=['monto','saldo'].includes(field)?number(event.target.value):event.target.value;
    row.nota='';el('bankPhotoAcknowledge').checked=false;updateChecks();
  });
  el('bankPhotoRows').addEventListener('change',event=>{
    if(!event.target.dataset.photoField||busy)return;
    const coalesced=photoCoalesce(draft.movimientos);
    draft.repetidos_fotos+=draft.movimientos.length-coalesced.length;draft.movimientos=coalesced;render();
  });
  el('bankPhotoRows').addEventListener('click',event=>{
    if(!event.target.closest('[data-photo-delete]')||busy)return;
    draft.movimientos=draft.movimientos.filter(row=>row.clave!==event.target.closest('tr').dataset.photoKey);el('bankPhotoAcknowledge').checked=false;render();
  });
  el('bankPhotoBalanceChoice').addEventListener('change',()=>{
    const value=el('bankPhotoBalanceChoice').value,balance=value===''?null:draft.saldos[Number(value)];
    el('bankPhotoAvailable').value=balance?.disponible??'';el('bankPhotoAccounting').value=balance?.contable??'';updateChecks();
  });
  for(const id of ['bankPhotoAvailable','bankPhotoAccounting','bankPhotoAcknowledge'])el(id).addEventListener('input',updateChecks);
  function cancel(){if(busy)return;dialog.close();draft=null;clearSources();status('Carga cancelada. No se guardaron datos.');}
  el('bankPhotoCancel').addEventListener('click',cancel);
  dialog.addEventListener('cancel',event=>{event.preventDefault();cancel();});
  el('bankPhotoConfirm').addEventListener('click',async()=>{
    if(busy||el('bankPhotoConfirm').disabled)return;
    setBusy(true);el('bankPhotoError').textContent='Guardando respaldo y movimientos…';
    dialog.querySelectorAll('input,select,textarea,button').forEach(control=>control.disabled=true);
    try{
      const result=await api('/api/banco-fotos/confirmar','POST',{id:draft.id,cargado:draft.cargado,movimientos:sorted(),saldo_disponible:number(el('bankPhotoAvailable').value),saldo_contable:number(el('bankPhotoAccounting').value),aceptar_desajustes:el('bankPhotoAcknowledge').checked},60000);
      backupId=result.respaldo_id;el('bankPhotoBackup').hidden=false;draft=null;dialog.close();clearSources();await reload();
      status(`${result.nuevos} movimientos nuevos · ${result.ya_estaban} ya estaban. Respaldo guardado.`);
    }catch(error){el('bankPhotoError').textContent=error.message;}
    finally{setBusy(false);dialog.querySelectorAll('input,select,textarea,button').forEach(control=>control.disabled=false);if(draft)updateChecks();}
  });
  el('bankPhotoBackup').addEventListener('click',async()=>{
    if(!backupId)return;
    try{const data=await api(`/api/banco-fotos/respaldo?id=${encodeURIComponent(backupId)}`);const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=`respaldo-banco-${backupId}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);}catch(error){status(error.message,true);}
  });
}

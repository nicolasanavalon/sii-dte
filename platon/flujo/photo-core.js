export function photoDescription(value) {
  return String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\b(app|traspaso|transferencia|pago)\b/g,' ').replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
}
export function photoSimilar(a,b) {
  a=photoDescription(a);b=photoDescription(b);
  if(!a||!b)return false;
  if(a===b)return true;
  const digits=x=>(x.match(/\d+/g)||[]).join('|');
  if(digits(a)&&digits(b)&&digits(a)!==digits(b))return false;
  const tokens=x=>new Set(x.split(' ').filter(t=>t.length>1));
  const x=tokens(a),y=tokens(b),common=[...x].filter(t=>y.has(t)).length;
  if(common>=2&&2*common/(x.size+y.size)>=0.85)return true;
  const limit=Math.floor(Math.max(a.length,b.length)*0.1);
  if(Math.min(a.length,b.length)<12||Math.abs(a.length-b.length)>limit)return false;
  let previous=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){
    const current=[i];
    for(let j=1;j<=b.length;j++)current[j]=Math.min(previous[j]+1,current[j-1]+1,previous[j-1]+(a[i-1]===b[j-1]?0:1));
    if(Math.min(...current)>limit)return false;
    previous=current;
  }
  return previous[b.length]<=limit;
}
export function photoSame(a,b) {
  return !!a.fecha&&a.fecha===b.fecha&&a.tipo===b.tipo&&a.monto>0&&a.monto===b.monto&&
    (a.saldo==null||b.saldo==null||a.saldo===b.saldo)&&photoSimilar(a.descripcion,b.descripcion);
}
export function photoFromBank(row) {
  return {...row,tipo:row.cargo>0?'cargo':'abono',monto:row.cargo||row.abono,saldo:row.saldo_conocido===0?null:row.saldo};
}
export function photoMerge(photos) {
  const rows=[];let repeated=0;
  for(const [photoIndex,photo]of photos.entries()) {
    const used=new Set();
    for(const [position,raw]of photo.movimientos.entries()) {
      const row={fecha:raw.fecha,descripcion:raw.descripcion,tipo:raw.tipo,monto:raw.monto,saldo:raw.saldo,nota:raw.nota||'',fuentes:[{foto:photoIndex,posicion:position}]};
      const index=rows.findIndex((other,i)=>!used.has(i)&&!other.fuentes.some(s=>s.foto===photoIndex)&&photoSame(other,row));
      if(index<0)rows.push({...row,clave:`foto-${photoIndex}-${position}`});
      else {const other=rows[index];other.fuentes.push(...row.fuentes);if(other.saldo==null)other.saldo=row.saldo;used.add(index);repeated++;}
    }
  }
  // Screenshot adjacency preserves multiple occurrences and their bank order.
  const edges=new Map(rows.map(row=>[row.clave,new Set()])),indegree=new Map(rows.map(row=>[row.clave,0]));
  for(let p=0;p<photos.length;p++) {
    const sequence=rows.filter(row=>row.fuentes.some(s=>s.foto===p)).sort((a,b)=>a.fuentes.find(s=>s.foto===p).posicion-b.fuentes.find(s=>s.foto===p).posicion);
    for(let i=1;i<sequence.length;i++){
      const a=sequence[i-1],b=sequence[i];
      if(a.fecha===b.fecha&&!edges.get(a.clave).has(b.clave)){edges.get(a.clave).add(b.clave);indegree.set(b.clave,indegree.get(b.clave)+1);}
    }
  }
  const output=[],remaining=new Map(rows.map(row=>[row.clave,row]));
  while(remaining.size){
    const available=[...remaining.values()].filter(row=>indegree.get(row.clave)===0);
    const row=(available.length?available:[...remaining.values()]).sort((a,b)=>String(b.fecha||'').localeCompare(a.fecha||''))[0];
    output.push(row);remaining.delete(row.clave);for(const key of edges.get(row.clave))indegree.set(key,indegree.get(key)-1);
  }
  return {movimientos:output,repetidos_fotos:repeated};
}
export function photoMatch(rows,existing) {
  const bank=existing.map(photoFromBank),used=new Set();
  return rows.map(row=>{
    const candidates=bank.filter(item=>!used.has(item.id)&&photoSame(row,item)).sort((a,b)=>Number(b.saldo!=null&&row.saldo===b.saldo)-Number(a.saldo!=null&&row.saldo===a.saldo));
    const match=candidates[0];if(match)used.add(match.id);
    return {...row,ya_estaba:!!match,existente_id:match?.id||null};
  });
}
export function photoCoalesce(rows) {
  const output=[];
  for(const row of rows){
    const match=output.find(other=>photoSame(other,row)&&!other.fuentes.some(a=>row.fuentes.some(b=>a.foto===b.foto)));
    if(match){match.fuentes.push(...row.fuentes);if(match.saldo==null)match.saldo=row.saldo;}
    else output.push({...row,fuentes:row.fuentes.map(source=>({...source}))});
  }
  return output;
}
export function photoBalanceErrors(rows) {
  const errors=new Map();
  for(let i=0;i<rows.length-1;i++){
    const current=rows[i],older=rows[i+1];
    if(current.saldo==null||older.saldo==null||!Number.isSafeInteger(current.monto)||!['cargo','abono'].includes(current.tipo))continue;
    const expected=older.saldo+(current.tipo==='cargo'?-current.monto:current.monto);
    if(expected!==current.saldo)errors.set(current.clave,{esperado:expected,diferencia:current.saldo-expected});
  }
  return errors;
}

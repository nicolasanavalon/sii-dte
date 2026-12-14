const ocrNormalize=text=>String(text||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const ocrMonths=['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
export function ocrDate(text){
  const normalized=ocrNormalize(text);
  let match=normalized.match(/\b(\d{1,2})\s+de\s+([a-z]+)\s+(?:del?\s+)?(20\d{2})\b/);
  let date=null;
  if(match&&ocrMonths.includes(match[2]))date=`${match[3]}-${String(ocrMonths.indexOf(match[2])+1).padStart(2,'0')}-${match[1].padStart(2,'0')}`;
  match=normalized.match(/\b(\d{1,2})[\/-](\d{1,2})[\/-](20\d{2})\b/);
  if(match)date=`${match[3]}-${match[2].padStart(2,'0')}-${match[1].padStart(2,'0')}`;
  const parsed=new Date(`${date}T00:00:00Z`);
  return date&&Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===date?date:null;
}
export function ocrAmount(text){
  const value=String(text).replace(/[\s$+−-]/g,'');
  if(!/^\d+(?:[.,]\d{3})*(?:,00|\.00)?$/.test(value))return null;
  const amount=Number(value.replace(/[,\.]00$/,'').replace(/[.,]/g,''));
  return Number.isSafeInteger(amount)?amount:null;
}
const center=word=>(word.bbox.y0+word.bbox.y1)/2;
export function parseBankOcr(data,width,isGreen=()=>false){
  const words=(data.blocks||[]).flatMap(block=>(block.paragraphs||[]).flatMap(paragraph=>(paragraph.lines||[]).flatMap(line=>line.words||[]))).filter(word=>word.text?.trim());
  const lines=[];
  for(const word of [...words].sort((a,b)=>center(a)-center(b)||a.bbox.x0-b.bbox.x0)){
    let line=lines.find(l=>Math.abs(l.y-center(word))<Math.max(6,(word.bbox.y1-word.bbox.y0)*0.6));
    if(!line){line={y:center(word),words:[]};lines.push(line);}line.words.push(word);
  }
  for(const line of lines){line.words.sort((a,b)=>a.bbox.x0-b.bbox.x0);line.text=line.words.map(w=>w.text).join(' ');line.fecha=ocrDate(line.text);}
  const dateLines=lines.filter(line=>line.fecha);
  const headers={};
  for(const word of words){const name=ocrNormalize(word.text).replace(/[^a-z]/g,'');if(['cargo','cargos','abono','abonos','saldo','descripcion','detalle'].includes(name))headers[name]={x:(word.bbox.x0+word.bbox.x1)/2,y:center(word)};}
  const web=!!((headers.cargo||headers.cargos)&&(headers.abono||headers.abonos)&&headers.saldo);
  const amounts=[];
  for(const word of words){
    if(!/\d/.test(word.text))continue;
    const hasCurrency=/\$/.test(word.text),grouped=/\d[.,]\d{3}/.test(word.text);
    if(!hasCurrency&&!grouped)continue;
    const monto=ocrAmount(word.text);if(monto===null)continue;
    const x=(word.bbox.x0+word.bbox.x1)/2,y=center(word);
    if(!web&&x<width*0.58)continue;
    const nearby=words.filter(other=>Math.abs(center(other)-y)<35&&other.bbox.x1<word.bbox.x0).map(other=>other.text).join(' ');
    const state=ocrNormalize(nearby);
    const kind=/disponible/.test(state)?'disponible':/contable/.test(state)?'contable':null;
    let column=null;
    if(web){const candidates=[['cargo',headers.cargo||headers.cargos],['abono',headers.abono||headers.abonos],['saldo',headers.saldo]];column=candidates.sort((a,b)=>Math.abs(a[1].x-x)-Math.abs(b[1].x-x))[0][0];}
    const minus=/[-−]/.test(word.text)||words.some(other=>other!==word&&Math.abs(center(other)-y)<12&&word.bbox.x0-other.bbox.x1<15&&other.bbox.x1<=word.bbox.x0&&/^[-−]$/.test(other.text));
    const plus=/\+/.test(word.text),green=isGreen(word.bbox);
    amounts.push({word,x,y,monto,kind,column,dudoso:!hasCurrency&&!web||word.confidence<65,tipo:column&&column!=='saldo'?column:green||plus?'abono':minus?'cargo':'desconocido'});
  }
  const rows=[],metadata={saldo_disponible:null,saldo_contable:null};
  for(const amount of amounts)if(amount.kind&&!amount.dudoso)metadata[`saldo_${amount.kind}`]=amount.monto;
  const anchors=amounts.filter(a=>!a.kind&&(!web||a.column!=='saldo')&&a.monto>0).sort((a,b)=>a.y-b.y);
  for(const [i,anchor]of anchors.entries()){
    const nearDate=dateLines.filter(line=>line.y<=anchor.y+15).at(-1);
    const top=i?(anchors[i-1].y+anchor.y)/2:Math.max(0,anchor.y-65);
    const bottom=i+1<anchors.length?(anchor.y+anchors[i+1].y)/2:anchor.y+55;
    let descriptionWords=words.filter(word=>center(word)>top&&center(word)<bottom&&word.bbox.x1<anchor.word.bbox.x0-12&&(!web?word.bbox.x0>width*0.13:word.bbox.x0>(headers.descripcion?.x||headers.detalle?.x||width*0.1)-60));
    descriptionWords=descriptionWords.filter(word=>(web?!ocrDate(word.text):!dateLines.some(line=>line.words.includes(word)))&&(!/^[\d$+.,/()-]+$/.test(word.text)||/^\d{7,}$/.test(word.text))&&!/^movimientos$/i.test(word.text));
    let descripcion=descriptionWords.sort((a,b)=>Math.abs(center(a)-center(b))<10?a.bbox.x0-b.bbox.x0:center(a)-center(b)).map(word=>word.text).join(' ').trim();
    if(!descripcion||/^(disponible|contable|cuenta corriente|saldo)/i.test(descripcion))continue;
    descripcion=descripcion.replace(/^[^a-zA-ZÁÉÍÓÚáéíóúñÑ]+/,'').slice(0,2000);
    const saldo=web?amounts.find(a=>a.column==='saldo'&&Math.abs(a.y-anchor.y)<18)?.monto??null:null;
    rows.push({fecha:nearDate?.fecha||null,descripcion,tipo:anchor.tipo,monto:anchor.dudoso?null:anchor.monto,saldo,nota:[!nearDate?'Revisar fecha: encabezado fuera de la captura':'',anchor.dudoso?`Revisar monto: ${anchor.word.text}`:''].filter(Boolean).join(' · ')});
  }
  return {...metadata,movimientos:rows};
}
export function completePhotoDates(photos){
  for(const photo of photos)for(const row of photo.movimientos){
    if(row.fecha)continue;
    const matches=photos.flatMap(p=>p.movimientos).filter(other=>other.fecha&&other.monto===row.monto&&other.tipo===row.tipo&&ocrNormalize(other.descripcion).replace(/\W/g,'')===ocrNormalize(row.descripcion).replace(/\W/g,''));
    const dates=[...new Set(matches.map(other=>other.fecha))];
    if(dates.length===1){row.fecha=dates[0];row.nota='';}
  }
  return photos;
}

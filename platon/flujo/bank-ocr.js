import {parseBankOcr,completePhotoDates} from './bank-ocr-parse.js';
import {photoMerge} from './photo-core.js';

let library;
function loadOcr(){
  if(!library)library=new Promise((resolve,reject)=>{
    const script=document.createElement('script');script.src='https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js';script.crossOrigin='anonymous';
    script.onload=()=>window.Tesseract?resolve(window.Tesseract):reject(Error('No se pudo iniciar el lector'));
    script.onerror=()=>reject(Error('No se pudo descargar el lector. Revisa tu conexión e inténtalo otra vez.'));
    document.head.append(script);
  }).catch(error=>{library=null;throw error;});
  return library;
}
async function photoCanvas(file){
  if(file.size>25000000)throw Error(`${file.name}: la imagen supera 25 MB`);
  const url=URL.createObjectURL(file),image=new Image();
  try{
    image.src=url;await image.decode();
    const scale=Math.min(1,2400/Math.max(image.naturalWidth,image.naturalHeight));
    const canvas=document.createElement('canvas');canvas.width=Math.round(image.naturalWidth*scale);canvas.height=Math.round(image.naturalHeight*scale);
    const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0,canvas.width,canvas.height);return canvas;
  }catch{throw Error(`No se pudo abrir ${file.name}. Prueba con una captura JPG o PNG.`);}
  finally{URL.revokeObjectURL(url);}
}
export async function readBankPhotosLocal(files,onProgress){
  const cargado=new Date().toISOString();
  onProgress('Preparando lector local…');
  const Tesseract=await loadOcr();let current=0;
  const worker=await Tesseract.createWorker('spa',1,{workerPath:'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/worker.min.js',corePath:'https://cdn.jsdelivr.net/npm/tesseract.js-core@6.0.0',langPath:'https://tessdata.projectnaptha.com/4.0.0',logger:message=>{
    if(message.status==='recognizing text')onProgress(`Leyendo foto ${current+1} de ${files.length} · ${Math.round((message.progress||0)*100)} %`);
  }});
  const photos=[];
  try{
    await worker.setParameters({tessedit_pageseg_mode:Tesseract.PSM.SINGLE_BLOCK,preserve_interword_spaces:'1'});
    for(current=0;current<files.length;current++){
      const canvas=await photoCanvas(files[current]),context=canvas.getContext('2d');
      await worker.setParameters({tessedit_pageseg_mode:Tesseract.PSM.SINGLE_BLOCK,tessedit_char_whitelist:''});
      const {data}=await worker.recognize(canvas,{},{blocks:true});
      const allWords=(data.blocks||[]).flatMap(b=>(b.paragraphs||[]).flatMap(p=>(p.lines||[]).flatMap(l=>l.words||[])));
      const isWeb=allWords.some(w=>/^cargos?$/i.test(w.text))&&allWords.some(w=>/^abonos?$/i.test(w.text));
      const moneyWords=allWords.filter(word=>word.bbox.x0>canvas.width*0.55&&/\d/.test(word.text)&&(/\$/.test(word.text)||/\d[.,]\d{3}/.test(word.text))).slice(0,150);
      await worker.setParameters({tessedit_pageseg_mode:Tesseract.PSM.SINGLE_LINE,tessedit_char_whitelist:'0123456789.,'});
      for(const [index,word]of moneyWords.entries()){
        onProgress(`Verificando montos · foto ${current+1} de ${files.length} · ${index+1}/${moneyWords.length}`);
        const symbols=word.symbols||[],sign=/^[+−-]/.test(word.text)?word.text[0]:'',currencyIndex=sign?1:0;
        // In the app the currency glyph follows the sign. Read only the digit
        // region so a dollar glyph cannot become an extra 5 or 6 in the amount.
        if(isWeb&&!word.text.includes('$'))continue;
        if(!symbols[currencyIndex+1])continue;
        const currency=symbols[currencyIndex],digit=symbols[currencyIndex+1];
        const widths=symbols.slice(currencyIndex+1).filter(s=>/\d/.test(s.text)).map(s=>s.bbox.x1-s.bbox.x0).sort((a,b)=>a-b);
        if(!widths.length||currency.bbox.x1-currency.bbox.x0>widths[Math.floor(widths.length/2)]*1.8)continue;
        const left=Math.max(0,digit.bbox.x0-1),top=Math.max(0,word.bbox.y0-6),rectangle={left,top,width:Math.min(canvas.width-left,word.bbox.x1-left+6),height:Math.min(canvas.height-top,word.bbox.y1-top+6)};
        const checked=await worker.recognize(canvas,{rectangle},{text:true});
        const text=checked.data.text.trim().replace(/\s/g,'');
        if(text&&/\d/.test(text)){word.text=`${sign}$${text}`;word.confidence=checked.data.confidence;}
      }
      const green=bbox=>{
        const x=Math.max(0,Math.floor(bbox.x0)),y=Math.max(0,Math.floor(bbox.y0)),w=Math.min(canvas.width-x,Math.ceil(bbox.x1-bbox.x0)),h=Math.min(canvas.height-y,Math.ceil(bbox.y1-bbox.y0));
        if(w<1||h<1)return false;
        const pixels=context.getImageData(x,y,w,h).data;let count=0;
        for(let p=0;p<pixels.length;p+=4)if(pixels[p+1]>pixels[p]*1.25&&pixels[p+1]>pixels[p+2]*1.12&&pixels[p+1]>65&&pixels[p]<175)count++;
        return count>Math.max(5,w*h*0.008);
      };
      photos.push(parseBankOcr(data,canvas.width,green));canvas.width=1;canvas.height=1;
    }
  }finally{await worker.terminate();}
  completePhotoDates(photos);
  return {...photoMerge(photos),lectura_local:true,saldos:photos.map((p,foto)=>({foto,disponible:p.saldo_disponible,contable:p.saldo_contable})).filter(p=>p.disponible!==null||p.contable!==null),cargado};
}

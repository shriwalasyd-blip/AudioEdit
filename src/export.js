import { hasEffects, renderBlocks } from './timeline.js';
import { mp3Header } from './stream-source.js';

function waveHeader(length, count, rate, bits, float) {
  const stride=count*bits/8, size=length*stride;
  if (size>0xffffffff-36) throw Error('This export exceeds the 4 GB WAV limit.');
  const out=new Uint8Array(44), view=new DataView(out.buffer);
  const label=(i,s)=>out.set(new TextEncoder().encode(s),i);
  label(0,'RIFF'); view.setUint32(4,36+size+(size%2),true); label(8,'WAVEfmt ');
  view.setUint32(16,16,true);view.setUint16(20,float?3:1,true);
  view.setUint16(22,count,true);view.setUint32(24,rate,true);view.setUint32(28,rate*stride,true);
  view.setUint16(32,stride,true);view.setUint16(34,bits,true);label(36,'data');view.setUint32(40,size,true);
  return out;
}
function pack(pcm,bits,float) {
  const data=new Uint8Array(pcm.length*pcm[0].length*bits/8), view=new DataView(data.buffer);
  const scale=2**(bits-1);
  for(let c=0;c<pcm.length;c++) {
    const ch=pcm[c];
    for(let i=0,p=c*bits/8;i<ch.length;i++,p+=pcm.length*bits/8) {
      if(float) {view.setFloat32(p,ch[i],true);continue;}
      const v=Math.min(scale-1,Math.max(-scale,Math.round(ch[i]*scale)));
      if(bits===16) view.setInt16(p,v,true);
      else if(bits===24) {view.setUint16(p,v,true);data[p+2]=v>>16;}
      else if(bits===32) view.setInt32(p,v,true);
      else data[p]=v+128;
    }
  }
  return data;
}

// LAME emits a continuous frame stream. Add one seek table, delay and end
// padding for the entire file, never an encoder restart at each cut.
function xingTable() {
  const offsets=[];
  let first,tail=new Uint8Array(),offset=0;
  return {
    feed(chunk) {
      const data=new Uint8Array(tail.length+chunk.length);
      data.set(tail);data.set(chunk,tail.length);
      let i=0;
      while(i+4<=data.length) {
        const frame=mp3Header(data,i);
        if(!frame) throw Error('Invalid MP3 output frame.');
        if(i+frame.size>data.length) break;
        first??=data.slice(i,i+4);
        offsets.push(offset);offset+=frame.size;i+=frame.size;
      }
      tail=data.slice(i);
    },
    header(samples) {
      if(tail.length||!first) throw Error('Incomplete MP3 export.');
      const high=mp3Header(first).samples===1152;
      first[2]=(high?0x90:0x80)|(first[2]&12);
      const frame=mp3Header(first);
      const out=new Uint8Array(frame.size), view=new DataView(out.buffer);
      out.set(first);
      const x=frame.xing,enc=x+120,total=offset+frame.size;
      out.set(new TextEncoder().encode('Xing'),x);
      view.setUint32(x+4,15);view.setUint32(x+8,offsets.length);view.setUint32(x+12,total);
      for(let i=1;i<100;i++) out[x+16+i]=Math.min(255,Math.floor(256*(frame.size+offsets[Math.floor(offsets.length*i/100)])/total));
      view.setUint32(x+116,100);
      out.set(new TextEncoder().encode('LAME3.100'),enc);
      out[enc+9]=4;
      const delay=576, padding=offsets.length*frame.samples-samples-delay;
      if(padding<529||padding>4095) throw Error('Unexpected MP3 encoder padding.');
      out[enc+21]=delay>>4;out[enc+22]=(delay&15)*16+(padding>>8);out[enc+23]=padding&255;
      view.setUint32(enc+28,total);
      return out;
    }
  };
}

// Use a private temporary file when available. Deleting it is deferred until
// the browser has had time to consume the download URL.
async function outputSink(mime, large) {
  let dir,writer,handle,name;
  const parts=[];
  if(large && globalThis.navigator?.storage?.getDirectory) {
    dir=await navigator.storage.getDirectory();
    name='audioedit-export-'+crypto.randomUUID();
    handle=await dir.getFileHandle(name,{create:true});
    if(handle.createWritable) writer=await handle.createWritable();
    else {await dir.removeEntry(name);handle=null;}
  }
  const remove=async()=>{if(handle) await dir.removeEntry(name).catch(()=>{});};
  return {
    async write(data) {if(!data.length)return;if(writer) await writer.write(data);else parts.push(new Blob([data]));},
    async finish(header) {
      if(writer) {
        if(header){await writer.seek(0);await writer.write(header);}
        await writer.close();
        const file=await handle.getFile();
        return {blob:file.slice(0,file.size,mime),remove};
      }
      if(header)parts[0]=header;
      return {blob:new Blob(parts,{type:mime}),remove};
    },
    async abort(){if(writer)await writer.abort().catch(()=>{});await remove();}
  };
}
export async function streamExport(source,plan,effects,key,progress=()=>{}) {
  if (!plan.length) throw Error('Restore some audio before exporting.');
  if (source.file && !plan.intervals.length && !hasEffects(effects) && key===(source.info.offsets?'mp3':'wav'))
    return {blob:source.file,peak:0};
  const mp3=key==='mp3', {rate,count}=source;
  const float=source.info?.type===3 || !!source.info?.offsets;
  const bits=float?32:source.info?.bits||16;
  let encoder,index,header;
  if(mp3) {
    const {createMp3Encoder}=await import('../vendor/stream/encoder.js');
    encoder=await createMp3Encoder();
    encoder.configure({sampleRate:rate,outputSampleRate:rate,channels:count,vbrQuality:0});
    index=xingTable();
  } else header=waveHeader(plan.length,count,rate,bits,float);
  const sink=await outputSink(mp3?'audio/mpeg':'audio/wav',plan.length*count*(mp3 ? .4 : bits/8)>32*1024*1024);
  let peak=0,done=0,last=performance.now(),reserved=false;
  async function emit(data) {
    if(!data.length)return;
    if(!reserved){
      const first=data.slice(0,4);
      first[2]=(mp3Header(first).samples===1152?0x90:0x80)|(first[2]&12);
      await sink.write(new Uint8Array(mp3Header(first).size));reserved=true;
    }
    index.feed(data);
    await sink.write(data);
  }
  try {
    if(header)await sink.write(header);
    for await(const pcm of renderBlocks(source,plan,effects)) {
      for(const ch of pcm)for(let i=0;i<ch.length;i++)peak=Math.max(peak,Math.abs(ch[i]));
      if(mp3) await emit(encoder.encode(pcm).slice());
      else await sink.write(pack(pcm,bits,float));
      done+=pcm[0].length;
      if(performance.now()-last>50){
        progress(done/plan.length,'Saving edited audio on this device…');
        await new Promise(resolve=>setTimeout(resolve,0));last=performance.now();
      }
    }
    if(mp3)await emit(encoder.finalize().slice());
    else if(plan.length*count*bits/8%2)await sink.write(new Uint8Array(1));
    return {...await sink.finish(mp3?index.header(plan.length):null),peak};
  } catch(error){await sink.abort();throw error;}
}

// A tab can close before the download cleanup timer runs. Only remove our
// own abandoned temporary exports, never an active export from another tab.
export async function pruneExports(){
  if(!navigator.storage?.getDirectory)return;
  const dir=await navigator.storage.getDirectory();
  for await (const [name,handle] of dir.entries()){
    if(!/^audioedit-export-[a-f0-9-]{36}$/.test(name))continue;
    if((await handle.getFile()).lastModified<Date.now()-3600000)await dir.removeEntry(name);
  }
}

import { normalizedCuts, subtractNoise, equalize, compress } from './audio-engine.js';

export function hasEffects({noise,eq,compressor}) {
  return !!(noise.enabled && noise.profile && noise.amount || eq.enabled && eq.bands.some(b=>b.gain) || compressor.enabled);
}

// A timeline consists of runs of retained source samples. Cuts never copy audio.
export function timeline(source,cuts) {
  const intervals = normalizedCuts(cuts,source.rate,source.length);
  let begin=0, length=0, previous;
  const runs=[];
  for (const next of [...intervals,null]) {
    const end=next?.start ?? source.length;
    if (end>begin) {
      runs.push({ begin,end,at:length,left:previous,right:next });
      length+=end-begin;
    }
    begin=next?.end; previous=next;
  }
  return { runs,length,intervals };
}

async function smoothEdges(source,plan) {
  const ramp=Math.max(2,Math.round(source.rate*.002));
  for (const cut of plan.intervals) {
    if (cut.auto !== undefined) continue;
    cut.auto=ramp;
    if (cut.fadeOut && cut.fadeIn) continue;
    if (cut.start && cut.end<source.length && !cut.fadeIn && !cut.fadeOut) {
      const left=await source.read(Math.max(0,cut.start-2),cut.start);
      const right=await source.read(cut.end,Math.min(source.length,cut.end+2));
      // Leave continuous joins alone. Check both value and slope on every channel.
      if (left.every((a,i)=>{
        const b=right[i],d=b[0]-a.at(-1);
        return Math.abs(d)<1e-6 && Math.abs((a.at(-1)-(a.at(-2)??a[0]))-((b[1]??b[0])-b[0]))<1e-5;
      })) cut.auto=0;
    }
  }
}

function gain(distance,explicit,auto) {
  if (explicit) return Math.min(1,distance/Math.max(1,explicit-1));
  if (!auto || distance>=auto) return 1;
  return .5-.5*Math.cos(Math.PI*distance/auto);
}

async function retained(source,plan,start,end) {
  const out=Array.from({length:source.count},()=>new Float32Array(end-start));
  let lo=0,hi=plan.runs.length;
  while (lo<hi) {
    const mid=(lo+hi)>>>1,r=plan.runs[mid];
    if (r.at+r.end-r.begin<=start) lo=mid+1; else hi=mid;
  }
  for(let i=lo;i<plan.runs.length;i++) {
    const r=plan.runs[i];
    if(r.at>=end) break;
    const a=r.begin+Math.max(0,start-r.at),b=Math.min(r.end,r.begin+end-r.at);
    const channels=await source.read(a,b);
    const dest=r.at+a-r.begin-start;
    for(let c=0;c<source.count;c++) out[c].set(channels[c],dest);
    const before=r.left, after=r.right;
    const n=before?.fadeIn||before?.auto||0,m=after?.fadeOut||after?.auto||0;
    for(let j=a;j<b;) {
      if(j-r.begin>=n && j<r.end-m) { j=r.end-m;continue; }
      const amp=Math.min(gain(j-r.begin,before?.fadeIn,n),gain(r.end-1-j,after?.fadeOut,m));
      for(const ch of out) ch[dest+j-a]*=amp;
      j++;
    }
  }
  return out;
}

// Adjacent blocks share filter and dynamics state. Spectral processing includes
// aligned context on both sides, discarded before the stateful stages.
export async function* renderBlocks(source,plan,settings,offset=0,block=65536,limit=plan.length) {
  const effects=structuredClone(settings);
  const spectral=effects.noise.enabled && effects.noise.profile && effects.noise.amount;
  const pad=spectral ? effects.noise.profile.fftSize*5 : 0;
  const hop=pad ? effects.noise.profile.fftSize/4 : 1;
  const states={};
  const report=async()=>{};
  for(let i=offset;i<limit;i+=block) {
    const end=Math.min(limit,i+block);
    const a=Math.max(0,Math.floor(i/hop)*hop-pad), b=Math.min(plan.length,end+pad);
    // Prepare only the joins near the playhead. Never scan removed audio.
    const nearby=plan.joins ??= plan.intervals.map((cut,index)=>{
      const prev=plan.intervals[index-1];
      cut.output=cut.start-(prev ? prev.end-prev.output : 0);
      return cut;
    });
    const margin=Math.ceil(source.rate*.002);
    await smoothEdges(source,{intervals:nearby.filter(c=>c.output>=a-margin && c.output<=b+margin)});
    let pcm=await retained(source,plan,a,b);
    if(spectral) {
      pcm=await subtractNoise(pcm,source.rate,effects.noise,report);
      pcm=pcm.map(ch=>ch.subarray(i-a,end-a));
    }
    await equalize(pcm,source.rate,effects.eq,report,states);
    await compress(pcm,source.rate,effects.compressor,report,states);
    yield pcm;
  }
}

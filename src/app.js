import { defaults, learnNoiseProfile, responseDb } from './audio-engine.js';
import { decodeFile, detectFormat, sniffFormat, encodeAudio, releaseCodecs } from './codecs.js';

import { openSource, memorySource, wavInfo, mp3Info, waveform } from './stream-source.js';
import { renderBlocks, timeline } from './timeline.js';
import { streamExport, pruneExports } from './export.js';
import { projectStore } from './project.js';

const $ = id => document.getElementById(id);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const icons = (id, name) => $(id).querySelector('use').setAttribute('href', `#i-${name}`);
const clock = (seconds, precise = true) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const totalMinutes = Math.floor(ms / 60000);
  const minutes = totalMinutes%60;
  const hours = totalMinutes>=60 ? Math.floor(totalMinutes/60)+':' : '';
  const secs = Math.floor(ms / 1000) % 60;
  return `${hours}${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}${precise ? `.${String(ms % 1000).padStart(3, '0')}` : ''}`;
};
const state = { audio: null, sampleRate: 44100, duration: 0, name: '', format: null, cuts: [], selectedCut: null,
  effects: defaults(), position: 0, viewStart: 0, timeZoom: 1, heightZoom: 1, selectedBand: 0,
  noiseSelection: false, noiseStart: 0, noiseEnd: .5,
  playing: false, busy: false, history: [], peaks: null };
let context, startedAt = 0, startedOffset = 0, sampleSource, notifyTimer, restartTimer, cutNumber = 0;
let playbackIntervals = [], resumeAfterEdit = false;
let playbackFrame = null;
let playTicket = 0, sampleTicket = 0;
let store, saveTimer, saveId=0, dirty=false, saveState='', lastEffect, effectGesture;
const playingNodes = new Set();
let activePlan;
const plan = () => activePlan ??= timeline(state.audio,state.cuts);
const maxZoom = () => Math.max(100,Math.ceil(state.duration/.25));
let activeGesture = null, pendingDraw = false;
const objectURLs = new Map();
const regionElements = new Map();

function notify(message, error = false) {
  clearTimeout(notifyTimer);
  $('notification').textContent = message;
  $('notification').classList.toggle('error', error);
  $('notification').hidden = false;
  notifyTimer = setTimeout(() => { $('notification').hidden = true; }, error ? 9000 : 5000);
}
function audioContext() {
  if (!context || context.state === 'closed') {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) throw new Error('This browser does not support Web Audio. Try a current Safari, Chrome, or Firefox.');
    context = new Audio();
  }
  return context;
}
function progress(value, message) {
  if (Number.isFinite(value)) $('progress-bar').value = value * 100;
  else $('progress-bar').removeAttribute('value');
  if (message) $('progress-text').textContent = message;
}
async function task(title, run) {
  if (state.busy) return;
  state.busy = true;
  stopPlayback(); stopSample();
  $('progress-title').textContent = title;
  progress(NaN, 'Working entirely on your device.');
  $('progress-dialog').showModal();
  try { return await run(); }
  catch (error) { notify(error.message || 'Could not process this audio. Try a smaller file.', true); }
  finally { state.busy = false; $('progress-dialog').close(); updateControls(); }
}
$('progress-dialog').addEventListener('cancel', event => event.preventDefault());

function cutIntervals() {
  return state.audio ? plan().intervals.map(c=>({start:c.start/state.sampleRate,end:c.end/state.sampleRate})) : [];
}
function outputDuration() {return state.audio ? plan().length/state.sampleRate : 0;}
function toOutput(original) {
  let result = original;
  for (const cut of cutIntervals()) {
    if (original >= cut.end) result -= cut.end - cut.start;
    else if (original >= cut.start) { result -= original - cut.start; break; }
    else break;
  }
  return Math.max(0, result);
}
function toOriginal(edited, intervals = cutIntervals()) {
  let result = edited, removed = 0;
  for (const cut of intervals) {
    if (edited >= cut.start - removed - .000001) { result += cut.end - cut.start; removed += cut.end - cut.start; }
    else break;
  }
  return clamp(result, 0, state.duration);
}
function playbackPosition() {
  if (state.playing && context) return toOriginal(startedOffset + Math.max(0,context.currentTime - startedAt), playbackIntervals);
  return state.position;
}
function stopSample() {
  sampleTicket++;
  if (sampleSource) { sampleSource.onended = null; try { sampleSource.stop(); } catch {} sampleSource.disconnect(); sampleSource = null; }
  icons('play-noise', 'play'); $('play-noise').setAttribute('aria-label', 'Play noise sample');
}
function stopPlayback() {
  if (state.playing) state.position = playbackPosition();
  state.playing = false; playTicket++;
  if (playbackFrame !== null) { cancelAnimationFrame(playbackFrame); playbackFrame = null; }
  for(const node of playingNodes){node.onended=null;try{node.stop();}catch{}node.disconnect();}
  playingNodes.clear();
  icons('play', 'play'); $('play').setAttribute('aria-label', 'Play');
  clearTimeout(restartTimer);
  resumeAfterEdit = false;
  updatePlayhead();
}
function invalidate() {
  const wasPlaying = state.playing || resumeAfterEdit;
  stopPlayback();
 
  activePlan=null;
  dirty=true; scheduleSave();
  resumeAfterEdit = wasPlaying;
  if (wasPlaying) restartTimer = setTimeout(() => { resumeAfterEdit = false; play(); }, 400);
  updateControls();
}
async function play(until) {
  if (!state.audio || state.busy) return;
  if (state.playing) { stopPlayback(); saveNow(); return; }
  const ticket=++playTicket;
  const rate=state.sampleRate, current=plan();
  if (!current.length) {notify('Restore a section before playing.',true);return;}
  try {
    stopSample();
    const ctx=audioContext();await ctx.resume();
    if(ticket!==playTicket || state.busy)return;
    let offset=Math.round(toOutput(state.position)*rate);
    if(offset>=current.length){offset=0;state.position=0;}
    const limit=typeof until==='number'?Math.min(current.length,Math.round(until*rate)):current.length;
    let next=0,queued=0;
    playbackIntervals=cutIntervals();
    startedOffset=offset/rate;startedAt=ctx.currentTime+3600;
    state.playing=true;
    icons('play','pause');$('play').setAttribute('aria-label','Pause');
    animatePlayback();
    for await (const pcm of renderBlocks(state.audio,current,state.effects,offset,32768,limit)) {
      if(ticket!==playTicket)return;
      while(next>ctx.currentTime+2.5){
        await new Promise(resolve=>setTimeout(resolve,100));
        if(ticket!==playTicket)return;
      }
      const buffer=ctx.createBuffer(pcm.length,pcm[0].length,rate);
      pcm.forEach((ch,i)=>buffer.copyToChannel(ch,i));
      const node=ctx.createBufferSource();node.buffer=buffer;node.connect(ctx.destination);
      if(!next || next<ctx.currentTime) {
        next=ctx.currentTime+.045;
        startedAt=next-queued/rate;
      }
      queued+=pcm[0].length;
      const final=offset+queued>=limit;
      node.onended=()=>{
        node.disconnect();playingNodes.delete(node);
        if(final && ticket===playTicket){
          stopPlayback();state.position=limit===current.length?state.duration:toOriginal(limit/rate);
          updatePlayhead();saveNow();
        }
      };
      playingNodes.add(node);node.start(next);next+=pcm[0].length/rate;
    }
  }catch(error){if(ticket===playTicket){stopPlayback();notify(error.message,true);}}
}
function animatePlayback() {
  if (!state.playing) return;
  state.position = playbackPosition();
  const span = viewSpan();
  if (state.position > state.viewStart + span || state.position < state.viewStart) {
    state.viewStart = clamp(state.position - span * .15, 0, state.duration - span);
    requestDraw();
  }
  updatePlayhead(); playbackFrame = requestAnimationFrame(animatePlayback);
}
function seek(value) {
  if (!state.audio || state.busy) return;
  const resume = state.playing;
  stopPlayback(); stopSample(); state.position = clamp(value, 0, state.duration);
  if(state.position<state.viewStart||state.position>state.viewStart+viewSpan()){
    state.viewStart=clamp(state.position-viewSpan()*.3,0,state.duration-viewSpan()); requestDraw();
  }
  scheduleSave();updatePlayhead(); if (resume && toOutput(state.position) < outputDuration() - 1/state.sampleRate) play();
}

function viewData(){
  const {position,viewStart,timeZoom,heightZoom,selectedCut,selectedBand,noiseSelection,noiseStart,noiseEnd,mark}=state;
  return {position,viewStart,timeZoom,heightZoom,selectedCut,selectedBand,noiseSelection,noiseStart,noiseEnd,mark,exportKey:$('export-format').value,theme:document.documentElement.dataset.theme};
}
function editData(){
  return structuredClone({cuts:state.cuts,history:state.history,effects:state.effects,cutNumber});
}
function status(message){
  saveState=message;
  $('session-status').textContent=message;
  $('session-status').classList.toggle('warning',message.startsWith('Unsaved'));
}
function scheduleSave(){
  if(!state.audio || !store || !state.persisted)return;
  if(dirty)status('Saving changes…');
  clearTimeout(saveTimer); saveTimer=setTimeout(saveNow,150);
}
async function saveNow(){
  clearTimeout(saveTimer);
  if(!state.audio||!store||!state.persisted)return;
  const currentView=viewData();
  const key=JSON.stringify(currentView);
  if(!dirty&&state.lastView===key)return;
  state.lastView=key;
  const id=++saveId;
  const data=dirty?editData():null;
  dirty=false;
  try{
    await store.save(data,currentView);
    if(id===saveId&&!dirty)status('Saved in this browser');
  }catch(error){
    if(id===saveId){dirty=true;state.persisted=false;status('Unsaved changes · Export before leaving');notify(error.message,true);}
  }
}
async function openRecording(file,saved){
  const format=saved?.format??sniffFormat(await file.slice(0,256).arrayBuffer(),detectFormat(file));
  let info=saved?.info;
  if(!info && format.key==='wav')info=await wavInfo(file);
  if(!info && format.key==='mp3')info=await mp3Info(file,progress);
  if(info)return {audio:openSource(file,info),format};
  const decoded=await decodeFile(file,audioContext(),progress);
  return {audio:memorySource(decoded.channels,decoded.sampleRate),format:decoded.format};
}
async function importFile(file,restored=null){
  if(!file||state.busy)return;
  if(!restored&&state.audio&&!confirm('Replace the current recording and its saved edits? Export first to keep a copy.')){
    $('file-input').value='';return;
  }
  if(!restored)navigator.storage?.persist?.().catch(()=>{});
  await task(restored?'Reopening your project':'Opening your audio',async()=>{
    if(!file.size)throw Error('Choose a non-empty audio file.');
    const {audio,format}=await openRecording(file,restored?.audio);
    if(!audio.length)throw Error('This file contains no audio.');
    const peaks=restored?.audio.peaks??await waveform(audio,progress);
    clearAudio();
    state.audio=audio;state.sampleRate=audio.rate;state.duration=audio.length/audio.rate;
    state.name=restored?.audio.name??file.name;state.format=format;state.peaks=peaks;
    state.noiseEnd=Math.min(.5,state.duration);
    if(restored){
      const {theme,exportKey,...view}=restored.view;
      $('export-format').value=exportKey==='wav'?'wav':'mp3';
      Object.assign(state,view,restored.edits);cutNumber=restored.edits.cutNumber;
      if(theme!==document.documentElement.dataset.theme)$('theme-toggle').click();
      state.savedSource=true;state.persisted=true;status('Saved in this browser');
    }else if(store){
      progress(NaN,'Saving a private copy in this browser…');
      try{
        await store.replace({file,name:file.name,format,info:audio.info,peaks},editData(),viewData());
        state.savedSource=true;state.persisted=true;status('Saved in this browser');
      }catch(error){
        status('Unsaved · Export before leaving');
        notify('Could not save locally. Check free space or other open tabs. The previous save is unchanged.',true);
      }
    }else status('Unsaved · Browser storage unavailable');
    state.lastView=JSON.stringify(viewData());lastEffect=structuredClone(state.effects);
    refreshSession();
  });
  $('file-input').value='';
}
async function restore(){
  pruneExports().catch(()=>{});
  try{
    store=await projectStore();
    const saved=await store.load();
    if(saved)await importFile(saved.audio.file,saved);
  }catch{store=null;notify('Local recovery unavailable. Export before closing the page.',true);}
  finally{$('import-button').disabled=false;$('empty-import').disabled=false;$('demo-button').disabled=false;}
}
function clearAudio() {
  activePlan=null;state.mark=null;state.savedSource=false;state.persisted=false;$('export-format').value='mp3';cutNumber=0;saveId++;dirty=false;clearTimeout(saveTimer);
  saveState='';effectGesture=null;state.selectedBand=0;
  stopPlayback(); stopSample(); releaseCodecs();
  activeGesture = null; pointers.clear();
  for (const node of regionElements.values()) node.remove();
  regionElements.clear();
  const canvas=$('waveform'); canvas.getContext('2d').clearRect(0,0,canvas.width,canvas.height);
  state.lastView=null;state.audio = null; state.peaks = null; state.duration = 0; state.position = 0;
  state.name = ''; state.format = null; state.cuts = []; state.selectedCut = null; state.history = [];
  state.effects = defaults(); state.viewStart = 0; state.timeZoom = 1; state.heightZoom = 1;
  state.noiseSelection = false; state.noiseStart = 0; state.noiseEnd = .5;
  for (const [url,remove] of objectURLs){URL.revokeObjectURL(url);remove?.();}
  objectURLs.clear();$('download-again').hidden=true;$('download-again').removeAttribute('href');
}
function refreshSession() {
  $('file-name').textContent = state.name || 'Untitled session';
  $('file-meta').textContent = state.audio ? `${state.format.label} · ${(state.sampleRate / 1000).toFixed(1)} kHz · ${state.audio.count === 1 ? 'Mono' : state.audio.count === 2 ? 'Stereo' : `${state.audio.count} channels`} · ${clock(state.duration, false)}` : 'Open WAV, MP3 or another audio file';
  $('empty-state').hidden = !!state.audio;
  $('noise-start').value = state.noiseStart; $('noise-end').value = state.noiseEnd;
  $('noise-profile-status').textContent = state.effects.noise.profile?'Saved noise profile':'No noise profile yet';
  document.body.classList.toggle('loaded',!!state.audio);
  $('time-zoom').max=Math.log2(maxZoom());
  syncEffects(); updateControls(); updateCutEditor(); requestDraw();
}
function updateControls() {
  const loaded = !!state.audio && !state.busy;
  for (const id of ['export-button','play','add-cut','to-start','to-end','fit','time-zoom','height-zoom','select-noise','play-noise','learn-noise','clear-session','noise-start','noise-end','seek-control']) $(id).disabled = !loaded;
  $('undo').disabled = !loaded || !state.history.length;
  $('close-file').hidden = !state.audio;
  $('noise-enabled').disabled = !state.effects.noise.profile;
  $('wave-view').tabIndex = loaded ? 0 : -1;
  $('seek-control').max = state.duration.toFixed(3);
  $('duration').textContent = clock(state.duration);
  const removed = state.duration - outputDuration();
  $('output-duration').textContent = !state.audio ? 'Ready when you are' : removed > 0 ? `${clock(outputDuration(), false)} after ${state.cuts.length} ${state.cuts.length === 1 ? 'cut' : 'cuts'}` : `${clock(state.duration, false)} original`;
  status(state.audio ? saveState : 'Audio stays on this device');
  $('mark-cut').disabled=!loaded;$('cancel-mark').hidden=state.mark==null;
  $('quick-hint').textContent=state.mark==null?'Tap the waveform and choose Add cut. For a longer section, mark the start first.':'Tap the other end on the waveform, then confirm the cut below.';
  $('mark-cut').textContent=state.mark==null?'Mark start':`Cut from ${clock(state.mark,false)} to here`;
  $('export-choice').hidden=state.format?.key!=='mp3';
  $('preview-cut').disabled=!loaded||!state.cuts.length;
  $('import-button').disabled=state.busy;
  updatePlayhead();
}
function updatePlayhead() {
  $('current-time').textContent = clock(state.position);
  const x = (state.position - state.viewStart) / viewSpan() * 100;
  $('playhead').hidden = !state.audio || x < 0 || x > 100;
  $('playhead').style.left = `${clamp(x,0,100)}%`;
  $('seek-control').value = state.position.toFixed(3);
  $('seek-control').setAttribute('aria-valuetext', clock(state.position));
}
function rememberCuts(){
  const cut=selectedCut(); if(!cut)return;
  state.history.push({type:'edit',before:{...cut}});
}
function rememberEffect(){
  if(!state.audio)return;
  if(!effectGesture?.saved)state.history.push({type:'effect',before:lastEffect});
  if(effectGesture)effectGesture.saved=true;
  lastEffect=structuredClone(state.effects);
}
function effectChanged(){rememberEffect();invalidate();}
function undo(){
  if(!state.history.length||state.busy)return;
  const item=state.history.pop();
  if(item.type==='effect') {
    state.effects=item.before;lastEffect=structuredClone(state.effects);syncEffects();
    $('noise-profile-status').textContent=state.effects.noise.profile?'Saved noise profile':'No noise profile yet';
  }else if(item.type==='add'){
    state.cuts.pop();state.selectedCut=item.previous;
  }else{
    if(item.type==='restore')state.cuts.splice(item.index,0,item.before);
    else Object.assign(state.cuts.find(c=>c.id===item.before.id),item.before);
    state.selectedCut=item.before.id;
  }
  const cut=selectedCut();
  if(cut && item.type!=='effect' && (cut.end<state.viewStart || cut.start>state.viewStart+viewSpan())){
    state.viewStart=clamp(cut.start-viewSpan()*.25,0,state.duration-viewSpan());
  }
  invalidate();updateCutEditor();requestDraw();saveNow();
}
function selectedCut() { return state.cuts.find(cut => cut.id === state.selectedCut); }
function addCut(range) {
  if (!state.audio || state.busy) return;
  const start = Math.min(range?.start??playbackPosition(), Math.max(0, state.duration - .001));
  state.history.push({type:'add',previous:state.selectedCut}); stopPlayback();state.mark=null;
  const cut = { id: ++cutNumber, start, end: range?.end??Math.min(state.duration, start + Math.min(.5, state.duration * .1)), fadeOut: 0, fadeIn: 0 };
  state.cuts.push(cut); state.selectedCut = cut.id; state.noiseSelection = false;
  if ((cut.end-cut.start)/viewSpan()*$('wave-view').clientWidth < 80) {
    state.timeZoom = clamp(state.duration / Math.max(.15,(cut.end-cut.start)*3),state.timeZoom,maxZoom());
    state.viewStart = clamp(cut.start-viewSpan()*.25,0,state.duration-viewSpan());
  }
  invalidate(); updateCutEditor(); requestDraw();
}
function updateCutEditor() {
  const cut = selectedCut(); $('cut-editor').hidden = !cut;
  const list=$('cut-select');
  if(list.options.length+1===state.cuts.length && (!list.options.length || list.lastElementChild.value===String(state.cuts.at(-2).id))) {
    list.add(new Option('Cut '+state.cuts.length,state.cuts.at(-1).id));
  }else if(list.options.length!==state.cuts.length || list.lastElementChild?.value!==String(state.cuts.at(-1)?.id)){
    const items=document.createDocumentFragment();
    state.cuts.forEach((item,i)=>items.append(new Option('Cut '+(i+1),item.id)));
    list.replaceChildren(items);
  }
  list.value=state.selectedCut;
  if (!cut) return;
  $('cut-start').value = cut.start.toFixed(3); $('cut-end').value = cut.end.toFixed(3);
  $('cut-start').max = state.duration; $('cut-end').max = state.duration;
  $('cut-fade-out').value = Math.round(cut.fadeOut * 1000); $('cut-fade-in').value = Math.round(cut.fadeIn * 1000);
}
function editCut(field, value, cutId = state.selectedCut) {
  const cut = state.cuts.find(item => item.id === cutId); if (!cut) return;
  if (field === 'start') cut.start = clamp(value, 0, cut.end - 1/state.sampleRate);
  else if (field === 'end') cut.end = clamp(value, cut.start + 1/state.sampleRate, state.duration);
  else cut[field] = clamp(value, 0, .5);
  invalidate(); updateCutEditor(); requestDraw();
}

function viewSpan() { return state.duration ? state.duration / state.timeZoom : 1; }
function requestDraw() { if (!pendingDraw) { pendingDraw = true; requestAnimationFrame(() => { pendingDraw = false; drawWave(); }); } }
function drawWave() {
  const canvas = $('waveform'), rect = canvas.getBoundingClientRect(), scale = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.max(1,Math.round(rect.width*scale)); canvas.height = Math.max(1,Math.round(rect.height*scale));
  const ctx = canvas.getContext('2d'); ctx.scale(scale,scale);
  const w = rect.width, h = rect.height, css = getComputedStyle(document.documentElement), middle = h/2;
  ctx.strokeStyle = css.getPropertyValue('--grid'); ctx.lineWidth = .6;
  for(let y=1;y<6;y++){ctx.beginPath();ctx.moveTo(0,h*y/6);ctx.lineTo(w,h*y/6);ctx.stroke();}
  for(let x=1;x<8;x++){ctx.beginPath();ctx.moveTo(w*x/8,0);ctx.lineTo(w*x/8,h);ctx.stroke();}
  if (state.audio && state.peaks) {
    const span = viewSpan(), sr = state.sampleRate, peaks=state.peaks;
    ctx.strokeStyle = css.getPropertyValue('--wave');ctx.lineWidth = Math.max(1,w>500?1.3:1);
    ctx.beginPath();
    for(let x=0;x<w;x+=1.5){
      const from=Math.floor((state.viewStart+x/w*span)*sr),to=Math.min(state.audio.length,Math.ceil((state.viewStart+(x+1.5)/w*span)*sr));
      let lo=0,hi=0;
      if(state.audio.channels && to-from<peaks.block*2){for(let i=from;i<to;i++)for(const channel of state.audio.channels){lo=Math.min(lo,channel[i]);hi=Math.max(hi,channel[i]);}}
      else{for(let b=Math.floor(from/peaks.block);b<=Math.min(peaks.min.length-1,Math.floor(to/peaks.block));b++){lo=Math.min(lo,peaks.min[b]);hi=Math.max(hi,peaks.max[b]);}}
      const gain=(h*.36)*state.heightZoom;
      ctx.moveTo(x,clamp(middle-hi*gain,20,h-22));ctx.lineTo(x,clamp(middle-lo*gain,20,h-22));
    }
    ctx.stroke();
  }
  const tickCount=w<400?4:6;
  $('timeline').replaceChildren(...Array.from({length:tickCount+1},(_,i)=>{const tick=document.createElement('span');const time=state.audio?state.viewStart+viewSpan()*i/tickCount:0;tick.textContent=viewSpan()<10&&state.audio?clock(time).slice(0,-2):clock(time,false);return tick;}));
  $('time-zoom').value = Math.log2(state.timeZoom); $('height-zoom').value=state.heightZoom;
  $('time-zoom-value').textContent=`${Number(state.timeZoom.toFixed(1))}×`; $('height-zoom-value').textContent=`${Number(state.heightZoom.toFixed(1))}×`;
  $('pan-row').hidden=state.timeZoom<=1; $('pan').value=state.duration>viewSpan()?state.viewStart/(state.duration-viewSpan()):0;
  const markX=(state.mark-state.viewStart)/viewSpan();
  $('mark-line').hidden=state.mark==null||markX<0||markX>1;
  $('mark-line').style.left=markX*100+'%';
  drawRegions(w);updatePlayhead();
}
function drawRegions(width) {
  const root = $('regions'), seen = new Set();
  const x = time => (time-state.viewStart)/viewSpan()*width;
  // Keep controls mounted while dragging or using a keyboard. Only their geometry changes.
  function element(key, create) {
    seen.add(key);
    if (!regionElements.has(key)) { const node = create(); regionElements.set(key,node); root.append(node); }
    return regionElements.get(key);
  }
  function pair(left, right) {
    const inset = 22, gap = 44;
    left = clamp(left,inset,width-inset); right = clamp(right,inset,width-inset);
    if (right-left < gap) {
      const midpoint = clamp((left+right)/2,inset+gap/2,width-inset-gap/2);
      left = midpoint-gap/2; right = midpoint+gap/2;
    }
    return [left,right];
  }
  function handle(position, kind, cutId, field, noise = false) {
    const key = noise ? `noise-${field}` : `cut-${cutId}-${field}`;
    const button = element(key, () => {
      const node = document.createElement('button'); node.innerHTML = '<span></span>';
      node.setAttribute('aria-label',noise ? `Noise sample ${field}` : field==='start' ? 'Cut start' : field==='end' ? 'Cut end' : field==='fadeOut' ? 'Fade out before cut' : 'Fade in after cut');
      node.addEventListener('pointerdown',event => {
        event.preventDefault(); event.stopPropagation();
        if (state.busy || activeGesture?.type==='handle') return;
        const cut = state.cuts.find(item => item.id===cutId);
        if (!noise && !cut) return;
        if (!noise) { state.selectedCut=cutId; rememberCuts(); updateCutEditor(); }
        const resume=state.playing; stopPlayback();
        activeGesture={type:'handle',pointer:event.pointerId,field,cutId,noise,x:event.clientX,
          value:noise ? (field==='start' ? state.noiseStart : state.noiseEnd) : cut[field],
          timePerPixel:viewSpan()/$('wave-view').getBoundingClientRect().width,resume};
        $('wave-view').setPointerCapture(event.pointerId); requestDraw();
      });
      node.addEventListener('keydown',event => {
        if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        let direction=event.key==='ArrowRight' ? 1 : -1;
        if (noise) {
          if (field==='start') state.noiseStart=clamp(state.noiseStart+direction*.01,0,state.noiseEnd-.001);
          else state.noiseEnd=clamp(state.noiseEnd+direction*.01,state.noiseStart+.001,state.duration);
          syncNoiseRange(); requestDraw();
        } else {
          const cut=state.cuts.find(item => item.id===cutId); if (!cut) return;
          if (field==='fadeOut') direction*=-1;
          state.selectedCut=cutId; rememberCuts(); editCut(field,cut[field]+direction*(kind==='fade' ? .001 : event.shiftKey ? .1 : .01),cutId);
        }
      });
      return node;
    });
    const cut=state.cuts.find(item => item.id===cutId);
    const value=noise ? (field==='start' ? state.noiseStart : state.noiseEnd) : cut[field];
    button.className=`region-handle ${kind} ${noise?'noise-handle':''}`;
    button.style.left=`${position}px`; button.style.zIndex=noise || cutId===state.selectedCut ? 10 : 5;
    button.dataset.cutId=cutId ?? ''; button.dataset.field=field;
    button.dataset.zero=kind==='fade' && value===0 ? 'true' : 'false';
    button.title=kind==='fade' ? `${Math.round(value*1000)} ms` : clock(value);
    button.setAttribute('aria-description',kind==='fade' ? `${Math.round(value*1000)} milliseconds. Drag outward or use arrow keys to add a fade.` : clock(value));
  }
  function guide(key, boundary, position, top) {
    const line=element(key,() => document.createElement('div')); line.className=`handle-guide ${top?'top':'bottom'}`;
    line.style.left=`${Math.min(boundary,position)}px`; line.style.width=`${Math.abs(position-boundary)}px`;
  }
  if (state.audio) for (const cut of state.cuts) {
    const a=x(cut.start), b=x(cut.end);
    if ((b<0 || a>width) && !(activeGesture?.type==='handle' && activeGesture.cutId===cut.id)) continue;
    const region=element(`cut-${cut.id}`,() => {
      const node=document.createElement('div'); const name=document.createElement('span'); name.className='region-name'; name.textContent='CUT'; node.append(name);
      node.addEventListener('pointerdown',event => { event.stopPropagation(); if (state.busy || activeGesture) return; state.selectedCut=cut.id; state.noiseSelection=false; updateCutEditor(); requestDraw(); });
      return node;
    });
    region.className=`cut-region ${cut.id===state.selectedCut?'selected':''}`;
    region.style.left=`${clamp(a,0,width)}px`; region.style.width=`${Math.max(1,Math.min(width,b)-Math.max(0,a))}px`;
    region.firstChild.hidden=b-a<=55;
    if(state.cuts.length>8 && cut.id!==state.selectedCut)continue;
    const fadeOutWidth=cut.fadeOut/viewSpan()*width, fadeInWidth=cut.fadeIn/viewSpan()*width;
    const topPositions=pair(a-fadeOutWidth-22,b+fadeInWidth+22);
    const bottomPositions=pair(a,b);
    for (const [i,field,boundary,direction,fadeWidth] of [[0,'fadeOut',a,-1,fadeOutWidth],[1,'fadeIn',b,1,fadeInWidth]]) {
      const edge=boundary+direction*fadeWidth;
      const wedge=element(`wedge-${cut.id}-${field}`,() => document.createElement('div'));
      wedge.className=`fade-wedge ${direction===1?'in':''}`; wedge.hidden=fadeWidth===0;
      wedge.style.left=`${Math.min(edge,boundary)}px`; wedge.style.width=`${fadeWidth}px`;
      handle(topPositions[i],'fade',cut.id,field); guide(`guide-${cut.id}-${field}`,edge,topPositions[i],true);
    }
    handle(bottomPositions[0],'position',cut.id,'start'); handle(bottomPositions[1],'position',cut.id,'end');
    guide(`guide-${cut.id}-start`,a,bottomPositions[0],false); guide(`guide-${cut.id}-end`,b,bottomPositions[1],false);
  }
  if (state.audio && state.noiseSelection) {
    const a=x(state.noiseStart),b=x(state.noiseEnd),positions=pair(a,b);
    const region=element('noise-region',() => { const node=document.createElement('div'); node.innerHTML='<span class="region-name">NOISE SAMPLE</span>'; return node; });
    region.className='noise-region'; region.style.left=`${a}px`; region.style.width=`${Math.max(1,b-a)}px`;
    handle(positions[0],'position',null,'start',true); handle(positions[1],'position',null,'end',true);
  }
  for (const [key,node] of regionElements) if (!seen.has(key)) { node.remove(); regionElements.delete(key); }
}

const pointers=new Map();
$('wave-view').addEventListener('pointerdown',event=>{
  if(!state.audio||state.busy||activeGesture?.type==='handle'||event.target.closest('button')||event.target.closest('.cut-region'))return;
  event.preventDefault();pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});$('wave-view').setPointerCapture(event.pointerId);
  if(pointers.size===2){const [a,b]=[...pointers.values()];activeGesture={type:'pinch',dx:Math.abs(a.x-b.x),dy:Math.abs(a.y-b.y),distance:Math.hypot(a.x-b.x,a.y-b.y),zoom:state.timeZoom,height:state.heightZoom,anchor:state.viewStart+viewSpan()*((a.x+b.x)/2-$('wave-view').getBoundingClientRect().left)/$('wave-view').clientWidth};}
  else{const resume=state.playing;stopPlayback();activeGesture={type:'seek',pointer:event.pointerId,resume};moveWavePointer(event);}
});
function moveWavePointer(event){
  if(!activeGesture)return;
  const rect=$('wave-view').getBoundingClientRect();
  if(activeGesture.type==='handle'&&activeGesture.pointer===event.pointerId){
    const g=activeGesture,delta=event.clientX-g.x;
    if(g.noise){if(g.field==='start')state.noiseStart=clamp(g.value+delta*g.timePerPixel,0,state.noiseEnd-1/state.sampleRate);else state.noiseEnd=clamp(g.value+delta*g.timePerPixel,state.noiseStart+1/state.sampleRate,state.duration);syncNoiseRange();requestDraw();}
    else{const value=g.value+delta*g.timePerPixel*(g.field==='fadeOut'?-1:1);editCut(g.field,value,g.cutId);}
  }else if(activeGesture.type==='pinch'&&pointers.size===2){
    const [a,b]=[...pointers.values()],g=activeGesture;
    const dx=Math.abs(a.x-b.x),dy=Math.abs(a.y-b.y),distance=Math.hypot(a.x-b.x,a.y-b.y);
    const horizontal=g.dx>=35,vertical=g.dy>=35;
    state.timeZoom=clamp(g.zoom*(horizontal?dx/g.dx:distance/g.distance),1,maxZoom());
    if(vertical)state.heightZoom=clamp(g.height*dy/g.dy,.5,5);
    const midpoint=clamp(((a.x+b.x)/2-rect.left)/rect.width,0,1);
    state.viewStart=clamp(g.anchor-viewSpan()*midpoint,0,state.duration-viewSpan());requestDraw();
  }else if(activeGesture.type==='seek'){state.position=clamp(state.viewStart+(event.clientX-rect.left)/rect.width*viewSpan(),0,state.duration);updatePlayhead();}
}
$('wave-view').addEventListener('pointermove',event=>{if(pointers.has(event.pointerId))pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});moveWavePointer(event);});
function finishPointer(event){
  pointers.delete(event.pointerId);
  if(!activeGesture)return;
  if(['handle','seek'].includes(activeGesture.type) && activeGesture.pointer!==event.pointerId)return;
  const resume=activeGesture.resume;
  if(activeGesture.type==='pinch'&&pointers.size){activeGesture={type:'idle'};return;}
  if(activeGesture.type==='handle'&&!activeGesture.noise){
    const last=state.history.at(-1);
    if(last?.type==='edit'&&JSON.stringify(last.before)===JSON.stringify(selectedCut()))state.history.pop();
    updateControls();
  }
  activeGesture=null;saveNow();if(resume)play();
}
$('wave-view').addEventListener('pointerup',finishPointer);$('wave-view').addEventListener('pointercancel',finishPointer);
$('wave-view').addEventListener('lostpointercapture',finishPointer);
$('wave-view').addEventListener('keydown',event=>{
  if(event.target!==$('wave-view')||!state.audio)return;
  if(['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){event.preventDefault();seek(event.key==='Home'?0:event.key==='End'?state.duration:state.position+(event.key==='ArrowRight'?1:-1)*(event.shiftKey?1:.1));}
  if(event.code==='Space'){event.preventDefault();play();}
});
$('seek-control').addEventListener('input',event=>seek(number(event.target.value)));
$('wave-view').addEventListener('wheel',event=>{
  if(!state.audio)return;
  if(event.ctrlKey||event.metaKey){event.preventDefault();const anchor=state.viewStart+viewSpan()*.5;state.timeZoom=clamp(state.timeZoom*Math.exp(-event.deltaY*.005),1,maxZoom());state.viewStart=clamp(anchor-viewSpan()*.5,0,state.duration-viewSpan());requestDraw();}
},{passive:false});
$('time-zoom').addEventListener('input',event=>{const anchor=state.position>=state.viewStart && state.position<=state.viewStart+viewSpan()?state.position:state.viewStart+viewSpan()*.5;state.timeZoom=2**number(event.target.value);state.viewStart=clamp(anchor-viewSpan()*.5,0,state.duration-viewSpan());requestDraw();});
$('height-zoom').addEventListener('input',event=>{state.heightZoom=number(event.target.value,1);requestDraw();});
$('pan').addEventListener('input',event=>{state.viewStart=number(event.target.value)*(state.duration-viewSpan());requestDraw();});
$('fit').addEventListener('click',()=>{state.timeZoom=1;state.heightZoom=1;state.viewStart=0;requestDraw();});

function syncNoiseRange(){ $('noise-start').value=state.noiseStart.toFixed(3);$('noise-end').value=state.noiseEnd.toFixed(3); }
$('select-noise').addEventListener('click',()=>{
  state.noiseSelection=!state.noiseSelection;
  if(state.noiseSelection){state.noiseStart=Math.min(state.position,Math.max(0,state.duration-.1));state.noiseEnd=Math.min(state.duration,state.noiseStart+.5);state.viewStart=clamp(state.noiseStart-viewSpan()*.1,0,state.duration-viewSpan());syncNoiseRange();notify('Drag the purple lower handles to select only background noise.');}
  requestDraw();$('wave-view').scrollIntoView({behavior:'smooth',block:'center'});
});
for(const field of ['start','end'])$(`noise-${field}`).addEventListener('change',event=>{
  if(!state.audio)return;state.noiseSelection=true;
  if(field==='start')state.noiseStart=clamp(number(event.target.value),0,state.noiseEnd-1/state.sampleRate);
  else state.noiseEnd=clamp(number(event.target.value),state.noiseStart+1/state.sampleRate,state.duration);
  syncNoiseRange();requestDraw();
});
$('play-noise').addEventListener('click',async()=>{
  if(!state.audio)return;if(sampleSource){stopSample();return;}
  try{stopPlayback();const ticket=++sampleTicket;const ctx=audioContext();await ctx.resume();if(!state.audio||state.busy)return;if(sampleSource){stopSample();return;}const start=Math.floor(state.noiseStart*state.sampleRate),end=Math.ceil(state.noiseEnd*state.sampleRate);
    if(end-start>state.sampleRate*30)throw Error('Select up to 30 seconds of background noise.');
    const section=await state.audio.read(start,Math.min(state.audio.length,end));
    if(ticket!==sampleTicket)return;
    const buffer=ctx.createBuffer(section.length,section[0].length,state.sampleRate);section.forEach((channel,i)=>buffer.copyToChannel(channel,i));
    sampleSource=ctx.createBufferSource();sampleSource.buffer=buffer;sampleSource.connect(ctx.destination);sampleSource.onended=stopSample;sampleSource.start();icons('play-noise','pause');$('play-noise').setAttribute('aria-label','Stop noise sample');
  }catch(error){notify(error.message,true);}
});
$('learn-noise').addEventListener('click',async()=>{
  if(!state.audio)return;
  await task('Learning the background noise',async()=>{
    await new Promise(resolve=>setTimeout(resolve,30));
    if(state.noiseEnd-state.noiseStart>30)throw Error('Select up to 30 seconds of background noise.');
    const section=await state.audio.read(Math.floor(state.noiseStart*state.sampleRate),Math.min(state.audio.length,Math.ceil(state.noiseEnd*state.sampleRate)));
    state.effects.noise.profile=learnNoiseProfile(section,state.sampleRate,0,section[0].length/state.sampleRate);state.effects.noise.enabled=true;
    $('noise-profile-status').textContent=`Profile learned · ${clock(state.noiseStart)}–${clock(state.noiseEnd)}`;
    $('noise-enabled').checked=true;state.noiseSelection=false;effectChanged();requestDraw();notify('Noise profile captured. Press Play to hear the reduction.');
  });
});
$('noise-amount').addEventListener('input',event=>{state.effects.noise.amount=number(event.target.value,50);$('noise-amount-value').textContent=state.effects.noise.amount;effectChanged();});

const svgNS='http://www.w3.org/2000/svg';
function svgElement(tag,attributes,text){const node=document.createElementNS(svgNS,tag);for(const [key,value]of Object.entries(attributes))node.setAttribute(key,value);if(text!==undefined)node.textContent=text;return node;}
const eqBounds={left:38,right:695,top:20,bottom:198};
const frequencyToX=f=>eqBounds.left+Math.log10(clamp(f,20,20000)/20)/3*(eqBounds.right-eqBounds.left);
const xToFrequency=x=>20*Math.pow(1000,clamp((x-eqBounds.left)/(eqBounds.right-eqBounds.left),0,1));
const gainToY=g=>eqBounds.top+(18-clamp(g,-18,18))/36*(eqBounds.bottom-eqBounds.top);
let compactEQ = false;
function drawEQGrid(){
  const grid=$('eq-grid');grid.replaceChildren();
  for(const gain of [-18,-12,-6,0,6,12,18]){const y=gainToY(gain);grid.append(svgElement('line',{x1:eqBounds.left,x2:eqBounds.right,y1:y,y2:y,'stroke-dasharray':gain===0?'':'2 4'}),svgElement('text',{x:29,y:y+3,'text-anchor':'end'},gain>0?`+${gain}`:`${gain}`));}
  for(const frequency of [20,50,100,200,500,1000,2000,5000,10000,20000]){const x=frequencyToX(frequency);grid.append(svgElement('line',{x1:x,x2:x,y1:eqBounds.top,y2:eqBounds.bottom}));if([20,100,1000,10000,20000].includes(frequency))grid.append(svgElement('text',{x,y:compactEQ?212:220,'text-anchor':'middle'},frequency>=1000?`${frequency/1000}k`:`${frequency}`));}
}
function resizeEQ(){
  const compact = $('eq-chart').clientWidth < 500;
  if(compact===compactEQ && $('eq-grid').children.length)return;
  compactEQ = compact;
  Object.assign(eqBounds,compact?{left:30,right:344,top:20,bottom:190}:{left:38,right:695,top:20,bottom:198});
  $('eq-chart').setAttribute('viewBox',compact?'0 0 360 220':'0 0 720 230');
  drawEQGrid();drawEQ();
}
function initEQ(){
  drawEQGrid();
  state.effects.eq.bands.forEach((band,i)=>{
    const node=svgElement('g',{class:'eq-node',tabindex:0,role:'slider','aria-label':`EQ band ${i+1} frequency and gain`,'aria-valuemin':-18,'aria-valuemax':18,'data-band':i});
    node.append(svgElement('circle',{r:23,class:'hit-target'}),svgElement('circle',{r:10,fill:`var(--band${i+1})`}),svgElement('text',{x:0,y:3,'text-anchor':'middle'},i+1));
    node.addEventListener('pointerdown',event=>{event.preventDefault();state.selectedBand=i;syncBand();node.setPointerCapture(event.pointerId);node.dataset.dragging='true';});
    node.addEventListener('pointermove',event=>{if(node.dataset.dragging!=='true')return;event.preventDefault();const point=new DOMPoint(event.clientX,event.clientY).matrixTransform($('eq-chart').getScreenCTM().inverse());band=state.effects.eq.bands[i];band.frequency=Math.round(xToFrequency(point.x));band.gain=Math.round(clamp(18-(point.y-eqBounds.top)/(eqBounds.bottom-eqBounds.top)*36,-18,18)*10)/10;effectChanged();drawEQ();syncBand();});
    const end=()=>{delete node.dataset.dragging;};node.addEventListener('pointerup',end);node.addEventListener('pointercancel',end);
    node.addEventListener('keydown',event=>{if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key))return;event.preventDefault();state.selectedBand=i;const item=state.effects.eq.bands[i];if(event.key==='ArrowLeft'||event.key==='ArrowRight')item.frequency=Math.round(clamp(item.frequency*(event.key==='ArrowRight'?1.05:1/1.05),20,20000));else item.gain=clamp(item.gain+(event.key==='ArrowUp'?.5:-.5),-18,18);effectChanged();drawEQ();syncBand();});
    node.addEventListener('click',()=>{state.selectedBand=i;drawEQ();syncBand();});$('eq-nodes').append(node);
    const q=document.createElement('div');q.className='q-control';q.style.setProperty('--band-color',`var(--band${i+1})`);
    q.innerHTML=`<button class="q-band" aria-label="Select EQ band ${i+1}"><span class="band-dot"></span>Band ${i+1}</button><label>Q<input type="number" min="0.2" max="10" step="0.1" value="1" aria-label="Band ${i+1} Q bandwidth"></label><input type="range" min="0.2" max="10" step="0.1" value="1" aria-label="Band ${i+1} Q bandwidth slider">`;
    q.querySelector('button').addEventListener('click',()=>{state.selectedBand=i;syncBand();drawEQ();});
    for(const input of q.querySelectorAll('input'))input.addEventListener(input.type==='number'?'change':'input',event=>{const value=clamp(number(event.target.value,1),.2,10);state.effects.eq.bands[i].q=value;for(const element of q.querySelectorAll('input'))element.value=value;effectChanged();drawEQ();});$('q-controls').append(q);
  });drawEQ();syncBand();
}
function drawEQ(){
  const points=[];for(let i=0;i<=220;i++){const x=eqBounds.left+i/220*(eqBounds.right-eqBounds.left),frequency=xToFrequency(x);const db=state.effects.eq.enabled?responseDb(state.effects.eq.bands,frequency,state.sampleRate):0;points.push(`${x.toFixed(2)},${gainToY(db).toFixed(2)}`);}
  const path=`M${points.join(' L')}`;$('eq-line').setAttribute('d',path);$('eq-fill').setAttribute('d',`${path} L${eqBounds.right},${gainToY(0)} L${eqBounds.left},${gainToY(0)}Z`);
  [...$('eq-nodes').children].forEach((node,i)=>{const band=state.effects.eq.bands[i];node.setAttribute('transform',`translate(${frequencyToX(band.frequency)},${gainToY(band.gain)})`);node.classList.toggle('selected',state.selectedBand===i);node.setAttribute('aria-valuenow',band.gain);node.setAttribute('aria-valuetext',`${band.frequency} Hz, ${band.gain} dB, Q ${band.q}`);});
  [...$('q-controls').children].forEach((node,i)=>node.classList.toggle('selected',state.selectedBand===i));
}
function syncBand(){const band=state.effects.eq.bands[state.selectedBand];$('eq-frequency').value=band.frequency;$('eq-gain').value=band.gain;$('selected-band-label').textContent=`BAND ${state.selectedBand+1} SELECTED`;[...$('q-controls').children].forEach((node,i)=>node.classList.toggle('selected',state.selectedBand===i));}
for(const [id,field,min,max]of [['eq-frequency','frequency',20,20000],['eq-gain','gain',-18,18]])$(id).addEventListener('change',event=>{state.effects.eq.bands[state.selectedBand][field]=clamp(number(event.target.value),min,max);effectChanged();drawEQ();syncBand();});
const compressorControls=[['threshold','Threshold',-60,0,1,'dB'],['ratio','Ratio',1,20,.1,':1'],['attack','Attack',.1,100,.1,'ms'],['release','Release',10,1000,10,'ms'],['knee','Soft knee',0,40,1,'dB'],['makeup','Makeup gain',0,18,.5,'dB']];
function initCompressor(){for(const [key,label,min,max,step,unit]of compressorControls){const wrapper=document.createElement('label');wrapper.innerHTML=`<span class="control-label">${label}<output id="compressor-${key}-value"></output></span><input id="compressor-${key}" type="range" min="${min}" max="${max}" step="${step}" aria-label="Compressor ${label.toLowerCase()}">`;wrapper.querySelector('input').addEventListener('input',event=>{state.effects.compressor[key]=number(event.target.value);syncCompressor();effectChanged();});$('compressor-controls').append(wrapper);}syncCompressor();}
function syncCompressor(){for(const[key,,,,,unit]of compressorControls){const value=state.effects.compressor[key];$(`compressor-${key}`).value=value;$(`compressor-${key}-value`).textContent=`${Number(value.toFixed(1))}${unit===':1'?':1':` ${unit}`}`;}}
function syncEffects(){for(const type of ['noise','eq','compressor'])$(`${type}-enabled`).checked=state.effects[type].enabled;$('noise-amount').value=state.effects.noise.amount;$('noise-amount-value').textContent=state.effects.noise.amount;[...$('q-controls').children].forEach((node,i)=>{for(const input of node.querySelectorAll('input'))input.value=state.effects.eq.bands[i].q;});drawEQ();syncBand();syncCompressor();}
for(const type of ['noise','eq','compressor'])$(`${type}-enabled`).addEventListener('change',event=>{state.effects[type].enabled=event.target.checked;effectChanged();if(type==='eq')drawEQ();});
$('reset-effects').addEventListener('click',()=>{state.effects=defaults();$('noise-profile-status').textContent='No noise profile yet';syncEffects();effectChanged();notify('Effects reset. Your cuts are kept.');});

$('import-button').addEventListener('click',()=>$('file-input').click());$('empty-import').addEventListener('click',()=>$('file-input').click());$('file-input').addEventListener('change',event=>importFile(event.target.files[0]));
$('demo-button').addEventListener('click',async()=>{
  const rate=44100;
  const channel=new Float32Array(rate*12);let seed=97531;
  for(let i=0;i<channel.length;i++){const t=i/rate;seed=(seed*16807)%2147483647;const noise=(seed/2147483647-.5)*.06;const envelope=t<1?0:Math.pow(Math.sin((t%1)*Math.PI),2)*(.3+.2*Math.sin(t*.8));channel[i]=noise+envelope*(Math.sin(2*Math.PI*220*t)*.6+Math.sin(2*Math.PI*330*t)*.25+Math.sin(2*Math.PI*440*t)*.15);}
  const demo=await encodeAudio([channel],rate,'wav');
  await importFile(new File([demo],'A little room to breathe.wav',{type:'audio/wav'}));
});
$('export-button').addEventListener('click',async()=>{
  if(!state.audio)return;
  if(!plan().length){notify('The entire recording is marked for removal. Restore a section before exporting.',true);return;}
  const format=state.format.key==='mp3'&&$('export-format').value==='wav'?detectFormat({name:'audio.wav'}):state.format;
  await task('Exporting '+format.label,async()=>{
    let result;
    if(['wav','mp3'].includes(format.key))result=await streamExport(state.audio,plan(),state.effects,format.key,progress);
    else {
      const channels=Array.from({length:state.audio.count},()=>new Float32Array(plan().length));
      let i=0;
      for await(const pcm of renderBlocks(state.audio,plan(),state.effects)){
        channels.forEach((ch,c)=>ch.set(pcm[c],i));i+=pcm[0].length;
      }
      result={blob:await encodeAudio(channels,state.sampleRate,format,progress)};
    }
    const url=URL.createObjectURL(result.blob);objectURLs.set(url,result.remove);
    const link=document.createElement('a');link.href=url;link.download=state.name.replace(/\.[^.]+$/,'')+'-edited.'+format.extension;
    document.body.append(link);
    // Long renders can outlive mobile browsers' download gesture. Keep an
    // explicit save link available without asking the user to render again.
    const manual=result.blob.size>32*1024*1024;
    if(!manual)link.click();
    link.remove();
    $('download-again').href=url;$('download-again').download=link.download;$('download-again').hidden=false;
    $('download-again').textContent=manual?'Save '+format.label+' to device':'Download again';
    if(manual)$('download-again').scrollIntoView({block:'center'});
    setTimeout(()=>{URL.revokeObjectURL(url);objectURLs.delete(url);result.remove?.();if($('download-again').href===url)$('download-again').hidden=true;},manual?600000:120000);
    notify(result.peak>1?'Some peaks exceed 0 dB. Reduce gain if you hear distortion.':manual?'Your export is ready. Tap Save to download it.':'Your edited '+format.label+' is ready.',result.peak>1);
  });
});
async function closeSession(){
  if(state.busy)return;
  await task('Clearing your project',async()=>{
    clearTimeout(saveTimer);saveId++;
    if(store && state.savedSource)await store.clear();
    const previous=store&&!state.savedSource;
    clearAudio();refreshSession();if(context){context.close().catch(()=>{});context=null;}
    notify(previous?'Closed unsaved audio. Any previous saved project is unchanged.':'Session cleared.');
  });
}
function requestClearSession(){if(state.busy||!state.audio)return;stopPlayback();stopSample();$('clear-dialog').showModal();}
$('close-file').addEventListener('click',requestClearSession);$('clear-session').addEventListener('click',requestClearSession);
$('cancel-clear').addEventListener('click',()=>$('clear-dialog').close());
$('confirm-clear').addEventListener('click',()=>{$('clear-dialog').close();closeSession();});
$('play').addEventListener('click',play);$('to-start').addEventListener('click',()=>seek(0));$('to-end').addEventListener('click',()=>seek(state.duration));$('add-cut').addEventListener('click',addCut);
$('undo').addEventListener('click',undo);
$('mark-cut').addEventListener('click',()=>{
  const at=playbackPosition();
  if(state.mark==null){state.mark=at;updateControls();requestDraw();saveNow();return;}
  if(Math.abs(at-state.mark)<1/state.sampleRate){notify('Tap another point on the waveform to set the end.');return;}
  addCut({start:Math.min(at,state.mark),end:Math.max(at,state.mark)});saveNow();
});
$('cancel-mark').addEventListener('click',()=>{state.mark=null;updateControls();requestDraw();saveNow();});
$('preview-cut').addEventListener('click',()=>{
  const cut=selectedCut();if(!cut)return;
  const join=toOutput(cut.start);stopPlayback();state.position=toOriginal(Math.max(0,join-2));play(join+2);
});
$('cut-select').addEventListener('change',event=>{stopPlayback();state.selectedCut=number(event.target.value);const cut=selectedCut();if(cut){
    state.position=cut.start;state.viewStart=clamp(cut.start-viewSpan()*.25,0,state.duration-viewSpan());
  }updateCutEditor();requestDraw();});
$('remove-cut').addEventListener('click',()=>{state.history.push({type:'restore',index:state.cuts.indexOf(selectedCut()),before:{...selectedCut()}});state.cuts=state.cuts.filter(cut=>cut.id!==state.selectedCut);state.selectedCut=state.cuts.at(-1)?.id??null;invalidate();updateCutEditor();requestDraw();});
for(const[id,field,multiplier]of [['cut-start','start',1],['cut-end','end',1],['cut-fade-out','fadeOut',.001],['cut-fade-in','fadeIn',.001]])$(id).addEventListener('change',event=>{rememberCuts();editCut(field,number(event.target.value)*multiplier);});
$('theme-toggle').addEventListener('click',()=>{const light=document.documentElement.dataset.theme!=='light';document.documentElement.dataset.theme=light?'light':'dark';icons('theme-toggle',light?'moon':'sun');$('theme-toggle').setAttribute('aria-label',light?'Switch to dark mode':'Switch to light mode');document.querySelector('meta[name="theme-color"]').content=light?'#ffffff':'#09080d';requestDraw();});
document.addEventListener('keydown',event=>{if(event.defaultPrevented||event.target.closest('input,select,button,[role="slider"]')||state.busy)return;if(event.code==='Space'&&state.audio){event.preventDefault();play();}if((event.metaKey||event.ctrlKey)&&event.key==='z'){event.preventDefault();$('undo').click();}});
document.addEventListener('dragover',event=>event.preventDefault());document.addEventListener('drop',event=>{event.preventDefault();importFile(event.dataTransfer.files[0]);});
document.addEventListener('pointerdown',e=>{if(e.target.closest('.effect'))effectGesture={};},true);
for(const event of ['pointerup','pointercancel'])document.addEventListener(event,()=>{effectGesture=null;if(dirty)saveNow();});
for(const event of ['click','change','input','keydown','wheel'])document.addEventListener(event,()=>{
  if(!state.audio||state.busy)return;
  if(dirty && !effectGesture && !activeGesture)saveNow();else scheduleSave();
});
setInterval(()=>{if(state.playing)saveNow();},3000);
function suspend(){stopPlayback();stopSample();saveNow();for(const remove of objectURLs.values())remove?.();$('file-input').value='';}
document.addEventListener('visibilitychange',()=>{if(document.hidden)saveNow();});
window.addEventListener('pagehide',suspend);
window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
new ResizeObserver(requestDraw).observe($('wave-view'));
initEQ();initCompressor();refreshSession();resizeEQ();
new ResizeObserver(resizeEQ).observe($('eq-chart'));

$('import-button').disabled=true;$('empty-import').disabled=true;$('demo-button').disabled=true;
restore();

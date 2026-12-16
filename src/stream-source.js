// File-backed PCM access. All offsets in the editor are per-channel sample frames.
const bytes = async (file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer());
const tag = (data, i) => String.fromCharCode(...data.subarray(i, i + 4));
const pause = () => new Promise(resolve => setTimeout(resolve, 0));

export async function wavInfo(file) {
  let fmt;
  for (let pos = 12; pos + 8 <= file.size;) {
    const data = await bytes(file, pos, pos + 48);
    const view = new DataView(data.buffer);
    const size = view.getUint32(4, true);
    if (tag(data, 0) === 'fmt ' && size >= 16) {
      const code = view.getUint16(8, true);
      const type = code === 65534 && size >= 40 ? view.getUint16(32, true) : code;
      const count = view.getUint16(10, true), rate = view.getUint32(12, true);
      const stride = view.getUint16(20, true), bits = view.getUint16(22, true);
      if (!(type === 1 && [8,16,24,32].includes(bits) || type === 3 && bits === 32)) return null;
      if (!count || count > 32 || !rate || stride !== bits / 8 * count) throw Error('Invalid WAV format.');
      fmt = { type, count, rate, bits, stride };
    }
    if (tag(data, 0) === 'data' && fmt) {
      if (!size || pos + 8 + size > file.size) throw Error('Empty or incomplete WAV recording.');
      return { ...fmt, offset: pos + 8, length: Math.floor(size / fmt.stride) };
    }
    pos += 8 + size + (size % 2);
  }
  throw Error('Missing WAV audio data.');
}

async function readPcm(file, info, start, end) {
  const { count, bits, type, offset, stride } = info;
  const data = await bytes(file, offset + start * stride, offset + end * stride);
  const view = new DataView(data.buffer);
  const channels = Array.from({ length: count }, () => new Float32Array(end - start));
  for (let c = 0; c < count; c++) {
    const out = channels[c];
    for (let i = 0, p = c * bits / 8; i < out.length; i++, p += stride) {
      if (type === 3) out[i] = view.getFloat32(p, true);
      else if (bits === 16) out[i] = view.getInt16(p, true) / 32768;
      else if (bits === 24) out[i] = (view.getInt8(p+2) * 65536 + view.getUint16(p,true)) / 8388608;
      else if (bits === 32) out[i] = view.getInt32(p, true) / 2147483648;
      else out[i] = (data[p] - 128) / 128;
    }
  }
  return channels;
}

const mpeg1 = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320];
const mpeg2 = [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
export function mp3Header(data, p = 0) {
  if (p + 4 > data.length || data[p] !== 255 || (data[p+1] & 230) !== 226) return null;
  const version = data[p+1] >> 3 & 3;
  if (version === 1) return null;
  const full = version === 3;
  const rate = [44100,48000,32000][data[p+2] >> 2 & 3] / (full ? 1 : version === 2 ? 2 : 4);
  const kbps = (full ? mpeg1 : mpeg2)[data[p+2] >> 4];
  if (!rate || !kbps) return null;
  const size = Math.floor((full ? 144000 : 72000) * kbps / rate) + (data[p+2] >> 1 & 1);
  const count = data[p+3] >> 6 === 3 ? 1 : 2;
  const side = full ? count === 1 ? 17 : 32 : count === 1 ? 9 : 17;
  return { size, count, rate, samples: full ? 1152 : 576, xing: 4 + side };
}

export async function mp3Info(file, progress = () => {}) {
  let pos = 0, header, delay = 0, padding = 0;
  const offsets = [];
  const head = await bytes(file, 0, 10);
  if (tag(head, 0).startsWith('ID3')) {
    pos = 10 + head.slice(6,10).reduce((n,b) => 128*n + (b&127), 0);
  }
  while (pos + 4 <= file.size) {
    const data = await bytes(file, pos, pos + 1024 * 1024 + 2048);
    let i = 0;
    while (i < 1024 * 1024 && i + 4 <= data.length) {
      const frame = mp3Header(data, i);
      if (!frame || i + frame.size > data.length) {
        if (header) {
          if (file.size-pos-i > 4096 && !['TAG','APE'].includes(tag(data,i).slice(0,3)))
            throw Error('Interrupted MP3 stream. Open a complete MP3 file.');
          break;
        }
        i++; continue;
      }
      if (!header) {
        if (i+frame.size+4 < data.length && !mp3Header(data,i+frame.size)) { i++; continue; }
        header = frame;
        const x = i + frame.xing;
        if (['Xing','Info'].includes(tag(data,x))) {
          const flags = data[x+7];
          const enc = x+8 + (flags&1 ? 4 : 0) + (flags&2 ? 4 : 0) + (flags&4 ? 100 : 0) + (flags&8 ? 4 : 0);
          if (/^(LAME|Lavf|Lavc|GOGO)/.test(tag(data,enc)) && enc+24 <= i+frame.size) {
            const leading = data[enc+21]*16 + (data[enc+22]>>4);
            const trailing = (data[enc+22]&15)*256 + data[enc+23];
            if (trailing >= 529) { delay = leading + 529; padding = trailing - 529; }
          }
          i += frame.size; continue;
        }
        if (tag(data,i+36)==='VBRI') { i += frame.size; continue; }
      }
      if (frame.rate !== header.rate || frame.count !== header.count || frame.samples !== header.samples)
        throw Error('MP3 sample rate or channel count changes during this file.');
      offsets.push(pos+i);
      i += frame.size;
    }
    pos += i;
    progress(pos/file.size * .08, 'Indexing MP3 frames…');
    if (i < 1024 * 1024) break;
  }
  const length = offsets.length * header?.samples - delay - padding;
  if (!(length > 0)) throw Error('No playable MP3 frames were found.');
  offsets.push(pos);
  return { ...header, length, delay, offsets: Float64Array.from(offsets) };
}

async function readMp3(file, info, start, end) {
  await import('../vendor/stream/decoder.js');
  const { offsets, samples, delay, count } = info;
  // Decode preceding frames to refill the Layer III bit reservoir and filter bank.
  const first = Math.max(0, Math.floor((start + delay) / samples) - (samples === 1152 ? 16 : 144));
  const last = Math.min(offsets.length-1, Math.ceil((end + delay) / samples) + 1);
  const data = await bytes(file, offsets[first], offsets[last]);
  const decoder = new globalThis['mpg123-decoder'].MPEGDecoder({ enableGapless: false });
  await decoder.ready;
  try {
    const pcm = decoder.decode(data);
    const from = start + delay - first * samples;
    if (pcm.errors?.length || pcm.samplesDecoded < from + end - start || pcm.sampleRate !== info.rate)
      throw Error('Could not decode MP3 accurately at this position.');
    return pcm.channelData.slice(0,count).map(channel => channel.slice(from,from + end - start));
  } finally { decoder.free(); }
}

export function openSource(file, info) {
  const { length, rate, count } = info;
  const size = 262144;
  let cache;
  async function read(start, end) {
    if (!(start >= 0 && end <= length && start < end)) throw Error('Invalid audio range.');
    if (!info.offsets) return readPcm(file, info, start, end);
    if (!cache || start < cache.start || end > cache.end) {
      const limit = Math.min(length,Math.max(end,start+size));
      cache = { start, end:limit, pcm:await readMp3(file, info, start, limit) };
    }
    return cache.pcm.map(channel => channel.subarray(start-cache.start,end-cache.start));
  }
  return { file, info, read, length, rate, count };
}

export function memorySource(channels, rate) {
  return { channels, rate, count:channels.length, length:channels[0].length,
    read:async (a,b) => channels.map(ch => ch.subarray(a,b)) };
}

export async function waveform(source, progress = () => {}) {
  const block = 256;
  const min = new Float32Array(Math.ceil(source.length / block)), max = new Float32Array(min.length);
  let last = performance.now();
  for (let start = 0; start < source.length; start += 262144) {
    const channels = await source.read(start, Math.min(start+262144,source.length));
    for (const channel of channels) {
      for (let i=0; i<channel.length; i+=block) {
        const b = (start+i)/block;
        let lo = min[b], hi = max[b];
        for (let j=i; j<Math.min(i+block,channel.length); j++) {
          lo = Math.min(lo,channel[j]); hi = Math.max(hi,channel[j]);
        }
        if (!Number.isFinite(lo+hi)) throw Error('Invalid audio samples.');
        min[b]=lo; max[b]=hi;
      }
    }
    if (performance.now()-last > 50) {
      progress(.08+.92*start/source.length,'Drawing the waveform…');
      await pause(); last = performance.now();
    }
  }
  return { min,max,block };
}

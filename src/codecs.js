/**
 * Audio files never leave this browser. FFmpeg uses its worker's in-memory
 * filesystem. Each job deletes its input/output in finally. Session storage
 * is handled separately by the project store.
 */

const FORMATS = {
  wav: { label: 'WAV', mime: 'audio/wav', encoder: 'pcm_s16le', container: 'wav' },
  mp3: { label: 'MP3', mime: 'audio/mpeg', encoder: 'libmp3lame', container: 'mp3', options: ['-q:a', '2'] },
  flac: { label: 'FLAC', mime: 'audio/flac', encoder: 'flac', container: 'flac', options: ['-sample_fmt', 's32', '-compression_level', '5'] },
  ogg: { label: 'Ogg Vorbis', mime: 'audio/ogg', encoder: 'libvorbis', container: 'ogg', options: ['-q:a', '5'] },
  // The published core's libopus encoder overflows its stack (upstream #591).
  // Its native Opus encoder produces the same format without that broken path.
  opus: { label: 'Opus', mime: 'audio/ogg', encoder: 'opus', container: 'opus', options: ['-strict', '-2', '-b:a', '128k', '-ar', '48000'] },
  m4a: { label: 'M4A / AAC', mime: 'audio/mp4', encoder: 'aac', container: 'ipod', options: ['-b:a', '192k', '-movflags', '+faststart'] },
  mp4: { label: 'MP4 / AAC', mime: 'audio/mp4', encoder: 'aac', container: 'mp4', options: ['-b:a', '192k', '-movflags', '+faststart'] },
  aac: { label: 'AAC', mime: 'audio/aac', encoder: 'aac', container: 'adts', options: ['-b:a', '192k'] },
  aiff: { label: 'AIFF', mime: 'audio/aiff', encoder: 'pcm_s24be', container: 'aiff' },
  aifc: { label: 'AIFF-C', mime: 'audio/aiff', encoder: 'pcm_f32be', container: 'aiff' },
  // wmav2 otherwise drops the final partial 2048-sample frame at 48 kHz.
  wma: { label: 'WMA', mime: 'audio/x-ms-wma', encoder: 'wmav2', container: 'asf', options: ['-b:a', '192k', '-af', 'apad=pad_len=2047'] },
  webm: { label: 'WebM / Opus', mime: 'audio/webm', encoder: 'opus', container: 'webm', options: ['-strict', '-2', '-b:a', '128k', '-ar', '48000'] },
};

const ALIASES = { wave: 'wav', aif: 'aiff', oga: 'ogg', m4b: 'm4a' };
const MIME_FORMATS = {
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/ogg': 'ogg', 'application/ogg': 'ogg', 'audio/opus': 'opus',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff', 'audio/x-ms-wma': 'wma', 'audio/webm': 'webm',
};

let codec = null;
let loadPromise = null;
let jobNumber = 0;
let jobs = Promise.resolve();

/** Same container/extension is retained; edited lossy audio is re-encoded. */
export function detectFormat(file) {
  const suffix = String(file?.name || '').match(/\.([^.]+)$/)?.[1]?.toLowerCase();
  const extensionKey = ALIASES[suffix] || suffix;
  const key = FORMATS[extensionKey] ? extensionKey : MIME_FORMATS[file?.type?.split(';')[0]] || extensionKey;
  const info = FORMATS[key];
  return info
    ? { ...info, key, extension: suffix || key, supported: true }
    : { key: key || 'unknown', extension: suffix || '', label: 'Unknown format', mime: file?.type || 'application/octet-stream', supported: false };
}

export function sniffFormat(input, descriptor) {
  const bytes = new Uint8Array(input, 0, Math.min(input.byteLength, 256));
  const header = String.fromCharCode(...bytes);
  let key;
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WAVE') key = 'wav';
  else if (header.startsWith('fLaC')) key = 'flac';
  else if (header.startsWith('OggS')) key = header.includes('OpusHead') ? 'opus' : 'ogg';
  else if (header.startsWith('FORM') && header.slice(8, 12) === 'AIFF') key = 'aiff';
  else if (header.startsWith('FORM') && header.slice(8, 12) === 'AIFC') key = 'aifc';
  else if (header.slice(4, 8) === 'ftyp') key = ['m4a', 'mp4'].includes(descriptor.key) ? descriptor.key : 'm4a';
  else if (header.startsWith('ID3')) key = 'mp3';
  else if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) key = 'aac';
  else if (bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2) key = 'mp3';
  else if ([0x1a, 0x45, 0xdf, 0xa3].every((byte, i) => bytes[i] === byte)) key = 'webm';
  else if ([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11].every((byte, i) => bytes[i] === byte)) key = 'wma';
  if (!key) return descriptor;
  // Preserve an existing compatible extension (for example .ogg with Opus).
  const compatible = descriptor.key === key || (key === 'opus' && descriptor.key === 'ogg');
  return { ...FORMATS[key], key, extension: compatible ? descriptor.extension : key, supported: true };
}

function report(callback, value, message) {
  callback?.(Math.max(0, Math.min(1, value)), message);
}

async function getCodec(onProgress) {
  if (codec?.loaded) return codec;
  if (!loadPromise) {
    report(onProgress, 0.03, 'Loading local audio codecs (31 MB)…');
    loadPromise = (async () => {
      const { FFmpeg } = await import('../vendor/ffmpeg/index.js');
      const instance = new FFmpeg();
      codec = instance;
      // The preview host requires smaller static assets. Reassemble the
      // unchanged binary only when a fallback codec is needed.
      const parts = await Promise.all(['aa','ab','ac','ad'].map(async suffix => {
        const url = new URL('../vendor/ffmpeg-core/part-' + suffix + '.bin', import.meta.url);
        const res = await fetch(url);
        if (!res.ok) throw Error('Codec download failed.');
        return res.blob();
      }));
      const wasmURL = URL.createObjectURL(new Blob(parts,{type:'application/wasm'}));
      try {
        await instance.load({
          coreURL: new URL('../vendor/ffmpeg-core/ffmpeg-core.js', import.meta.url).href,
          wasmURL,
        });
      } finally { URL.revokeObjectURL(wasmURL); }
      return instance;
    })().catch(error => {
      codec?.terminate();
      codec = null;
      loadPromise = null;
      throw new Error(`Audio codecs could not load. Open this app over HTTP or HTTPS. ${error?.message || error}`);
    });
  }
  return loadPromise;
}

function serial(task) {
  const job = jobs.then(task, task);
  jobs = job.catch(() => {});
  return job;
}

async function withCodec(onProgress, task) {
  return serial(async () => {
    const instance = await getCodec(onProgress);
    const names = [];
    const tail = [];
    const progress = ({ progress: value }) => report(onProgress, 0.15 + Math.min(1, Math.max(0, value)) * 0.8, 'Processing audio locally…');
    const log = ({ message }) => {
      tail.push(message);
      if (tail.length > 8) tail.shift();
    };
    instance.on('progress', progress);
    instance.on('log', log);
    const prefix = `audioedit-${++jobNumber}`;
    const filename = extension => {
      const name = `${prefix}-${names.length}.${extension}`;
      names.push(name);
      return name;
    };
    try {
      return await task(instance, filename, tail);
    } finally {
      instance.off('progress', progress);
      instance.off('log', log);
      for (const name of names) {
        try { await instance.deleteFile(name); } catch { /* A failed command may not create every output. */ }
      }
      tail.length = 0;
      // Also release the heap so deleted audio samples cannot linger between jobs.
      instance.terminate();
      if (codec === instance) {
        codec = null;
        loadPromise = null;
      }
    }
  });
}

function validateAudio(channels, sampleRate) {
  if (!Array.isArray(channels) || !channels.length || !channels[0]?.length) throw new Error('There is no audio to export.');
  if (channels.some(channel => channel.length !== channels[0].length)) throw new Error('Audio channel lengths do not match.');
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 384000) throw new Error('The audio sample rate is unsupported.');
}

/** Small built-in WAV encoder avoids downloading codecs for WAV sessions. */
export function encodeWav(channels, sampleRate, float = false) {
  validateAudio(channels, sampleRate);
  const channelCount = channels.length;
  const bytesPerSample = float ? 4 : 2;
  const dataSize = channels[0].length * channelCount * bytesPerSample;
  if (dataSize > 0xffffffff - 36) throw new Error('This audio is too large for a WAV file.');
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, float ? 3 : 1, true);
  view.setUint16(22, channelCount, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * bytesPerSample, true);
  view.setUint16(32, channelCount * bytesPerSample, true); view.setUint16(34, bytesPerSample * 8, true);
  text(36, 'data'); view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let frame = 0; frame < channels[0].length; frame++) {
    for (const channel of channels) {
      const sample = Number.isFinite(channel[frame]) ? channel[frame] : 0;
      if (float) view.setFloat32(offset, sample, true);
      else {
        const clipped = Math.max(-1, Math.min(1, sample));
        view.setInt16(offset, Math.round(clipped * (clipped < 0 ? 32768 : 32767)), true);
      }
      offset += bytesPerSample;
    }
  }
  return bytes;
}

/** Read FFmpeg's float WAV without resampling it through another AudioContext. */
function readFloatWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length));
  if (text(0, 4) !== 'RIFF' || text(8, 4) !== 'WAVE') throw new Error('The decoder returned invalid audio.');
  let channels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let floatFormat = false;
  let dataStart = 0;
  let dataSize = 0;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = view.getUint32(offset + 4, true);
    if (text(offset, 4) === 'fmt ') {
      const code = view.getUint16(offset + 8, true);
      channels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      blockAlign = view.getUint16(offset + 20, true);
      floatFormat = code === 3 || (code === 0xfffe && size >= 40 && view.getUint16(offset + 32, true) === 3);
    }
    if (text(offset, 4) === 'data') {
      dataStart = offset + 8;
      dataSize = Math.min(size, bytes.length - dataStart);
      break;
    }
    offset += 8 + size + (size & 1);
  }
  if (!channels || !sampleRate || !floatFormat || blockAlign !== channels * 4 || !dataSize) throw new Error('The decoder returned an unsupported PCM layout.');
  const frames = Math.floor(dataSize / blockAlign);
  const output = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      output[channel][frame] = view.getFloat32(dataStart + frame * blockAlign + channel * 4, true);
    }
  }
  return { channels: output, sampleRate };
}

export async function decodeFile(file, audioContext, onProgress) {
  if (!file?.size) throw new Error('Choose a non-empty audio file.');
  if (file.size >= 1024 ** 3) throw new Error('This file is too large for browser editing. Try a shorter recording.');
  report(onProgress, 0.02, 'Reading audio into memory…');
  const input = await file.arrayBuffer();
  const format = sniffFormat(input, detectFormat(file));
  if (!format.supported) throw new Error('Choose MP3, WAV, FLAC, Ogg, Opus, M4A, AAC, AIFF, WMA, or WebM audio.');
  try {
    const buffer = await audioContext.decodeAudioData(input.slice(0));
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i).slice());
    report(onProgress, 1, 'Audio ready');
    return { channels, sampleRate: buffer.sampleRate, format };
  } catch {
    // Browsers differ in their codecs. Self-hosted FFmpeg handles the remainder.
  }
  return withCodec(onProgress, async (instance, filename, logs) => {
    const source = filename(format.extension);
    const output = filename('wav');
    await instance.writeFile(source, new Uint8Array(input));
    const result = await instance.exec(['-hide_banner', '-i', source, '-map', '0:a:0', '-vn', '-c:a', 'pcm_f32le', '-f', 'wav', output]);
    if (result !== 0) throw new Error(`This file could not be decoded. It may be damaged or use an unsupported codec. ${logs.slice(-1).join('')}`);
    const decoded = readFloatWav(await instance.readFile(output));
    report(onProgress, 1, 'Audio ready');
    return { ...decoded, format };
  });
}

export async function encodeAudio(channels, sampleRate, format, onProgress) {
  validateAudio(channels, sampleRate);
  const descriptor = typeof format === 'string' ? detectFormat({ name: `audio.${format}` }) : format;
  const info = FORMATS[descriptor?.key || ALIASES[descriptor?.extension] || descriptor?.extension];
  if (!info || descriptor?.supported === false) throw new Error('The original audio format cannot be exported.');
  if (info.container === 'wav') {
    report(onProgress, 0.2, 'Encoding WAV locally…');
    const blob = new Blob([encodeWav(channels, sampleRate)], { type: info.mime });
    report(onProgress, 1, 'Export ready');
    return blob;
  }
  return withCodec(onProgress, async (instance, filename, logs) => {
    const source = filename('wav');
    const output = filename(descriptor.extension);
    await instance.writeFile(source, encodeWav(channels, sampleRate, true));
    const result = await instance.exec([
      '-hide_banner', '-i', source, '-map', '0:a:0', '-vn', '-map_metadata', '-1',
      '-c:a', info.encoder, ...(info.options || []), '-f', info.container, output,
    ]);
    if (result !== 0) throw new Error(`Could not export ${info.label}. ${logs.slice(-2).join(' ')}`);
    const bytes = await instance.readFile(output);
    const blob = new Blob([bytes], { type: info.mime });
    report(onProgress, 1, 'Export ready');
    return blob;
  });
}

/** Termination releases the codec worker and its complete temporary filesystem. */
export function releaseCodecs() {
  codec?.terminate();
  codec = null;
  loadPromise = null;
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', releaseCodecs);

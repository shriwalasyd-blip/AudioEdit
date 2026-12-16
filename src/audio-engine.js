/**
 * AudioEdit's in-memory audio processing. No browser storage or network access.
 * Times are in seconds; EQ/compressor controls are in dB, Hz and milliseconds.
 * The same renderer is used for previews and exports.
 */

export function defaults() {
  return {
    noise: { enabled: false, amount: 50, profile: null },
    eq: {
      enabled: true,
      bands: [80, 250, 1000, 4000, 12000].map(frequency => ({ frequency, gain: 0, q: 1 })),
    },
    compressor: { enabled: false, threshold: -24, ratio: 3, attack: 10, release: 150, knee: 12, makeup: 0 },
  };
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const now = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
const nextFrame = () => new Promise(resolve => setTimeout(resolve, 0));
const fftPlans = new Map();
const FLOAT32_MAX = 3.4028234663852886e38;

function validateAudio(channels, sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error('A valid audio sample rate is required.');
  if (!Array.isArray(channels) || channels.length === 0 || !channels[0] || !Number.isSafeInteger(channels[0].length)) throw new Error('Audio must contain at least one channel.');
  const length = channels[0].length;
  if (channels.some(channel => !channel || channel.length !== length)) throw new Error('Audio channels must have equal lengths.');
  return length;
}

function fftSizeFor(sampleRate) {
  return sampleRate > 64000 ? 2048 : sampleRate > 24000 ? 1024 : 512;
}

function fftPlan(size) {
  if (fftPlans.has(size)) return fftPlans.get(size);
  const bits = Math.log2(size);
  const reverse = new Uint32Array(size);
  const cosine = new Float64Array(size / 2);
  const sine = new Float64Array(size / 2);
  const window = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    let source = i;
    let reversed = 0;
    for (let bit = 0; bit < bits; bit++) {
      reversed = (reversed << 1) | (source & 1);
      source >>>= 1;
    }
    reverse[i] = reversed;
    // Square-root periodic Hann: analysis and synthesis multiply to Hann.
    window[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
    if (i < size / 2) {
      cosine[i] = Math.cos(2 * Math.PI * i / size);
      sine[i] = Math.sin(2 * Math.PI * i / size);
    }
  }
  const plan = { size, reverse, cosine, sine, window };
  fftPlans.set(size, plan);
  return plan;
}

function fft(real, imaginary, plan, inverse = false) {
  const { size, reverse, cosine, sine } = plan;
  for (let i = 0; i < size; i++) {
    const j = reverse[i];
    if (j > i) {
      const savedReal = real[i];
      const savedImaginary = imaginary[i];
      real[i] = real[j];
      imaginary[i] = imaginary[j];
      real[j] = savedReal;
      imaginary[j] = savedImaginary;
    }
  }
  for (let width = 2; width <= size; width *= 2) {
    const half = width / 2;
    const stride = size / width;
    for (let start = 0; start < size; start += width) {
      for (let j = 0; j < half; j++) {
        const index = j * stride;
        const wr = cosine[index];
        const wi = inverse ? sine[index] : -sine[index];
        const right = start + j + half;
        const left = start + j;
        const tr = wr * real[right] - wi * imaginary[right];
        const ti = wr * imaginary[right] + wi * real[right];
        real[right] = real[left] - tr;
        imaginary[right] = imaginary[left] - ti;
        real[left] += tr;
        imaginary[left] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < size; i++) {
      real[i] /= size;
      imaginary[i] /= size;
    }
  }
}

/** Learn the stationary spectrum from a section containing only unwanted noise. */
export function learnNoiseProfile(channels, sampleRate, start, end) {
  const length = validateAudio(channels, sampleRate);
  const from = clamp(Math.floor(finite(start, 0) * sampleRate), 0, length);
  const to = clamp(Math.ceil(finite(end, length / sampleRate) * sampleRate), 0, length);
  if (to <= from) throw new Error('Select a noise-only section before learning its noise profile.');
  const fftSize = fftSizeFor(sampleRate);
  const hopSize = fftSize / 4;
  const plan = fftPlan(fftSize);
  const bins = fftSize / 2 + 1;
  const real = new Float64Array(fftSize);
  const imaginary = new Float64Array(fftSize);
  const span = to - from;
  // Limit training work on very long selections; distribute frames throughout it.
  const frameCount = Math.min(256, Math.max(1, Math.floor((span - fftSize) / hopSize) + 1));
  const power = channels.map(() => new Float32Array(bins));
  let sumSquares = 0;
  let counted = 0;
  for (let channelIndex = 0; channelIndex < channels.length; channelIndex++) {
    const channel = channels[channelIndex];
    const spectrum = power[channelIndex];
    for (let frame = 0; frame < frameCount; frame++) {
      const frameStart = from + (frameCount === 1 ? 0 : Math.round(frame * Math.max(0, span - fftSize) / (frameCount - 1)));
      let windowEnergy = 0;
      for (let i = 0; i < fftSize; i++) {
        const position = frameStart + i;
        const sample = position < to ? channel[position] : 0;
        if (!Number.isFinite(sample)) throw new Error('The selected noise section contains invalid audio samples.');
        real[i] = sample * plan.window[i];
        imaginary[i] = 0;
        if (position < to) {
          windowEnergy += plan.window[i] * plan.window[i];
          sumSquares += sample * sample;
          counted++;
        }
      }
      fft(real, imaginary, plan);
      // Correct the estimator when the selected section is shorter than one window.
      const normalization = fftSize / 2 / Math.max(1, windowEnergy) / frameCount;
      for (let bin = 0; bin < bins; bin++) {
        spectrum[bin] += (real[bin] * real[bin] + imaginary[bin] * imaginary[bin]) * normalization;
      }
    }
  }
  return {
    version: 1,
    sampleRate,
    fftSize,
    hopSize,
    power,
    duration: span / sampleRate,
    rms: Math.sqrt(sumSquares / Math.max(1, counted)),
  };
}

/** RBJ peaking filters, normalized to a0 = 1. */
function coefficients(band, sampleRate) {
  const frequency = clamp(finite(band.frequency, 1000), Math.min(10, sampleRate / 4), sampleRate * 0.499);
  const gain = clamp(finite(band.gain, 0), -24, 24);
  const q = clamp(finite(band.q, 1), 0.1, 20);
  const amplitude = Math.pow(10, gain / 40);
  const omega = 2 * Math.PI * frequency / sampleRate;
  const alpha = Math.sin(omega) / (2 * q);
  const a0 = 1 + alpha / amplitude;
  return {
    b0: (1 + alpha * amplitude) / a0,
    b1: -2 * Math.cos(omega) / a0,
    b2: (1 - alpha * amplitude) / a0,
    a1: -2 * Math.cos(omega) / a0,
    a2: (1 - alpha / amplitude) / a0,
  };
}

/** Combined five-band EQ frequency response in dB, for drawing the EQ graph. */
export function responseDb(bands, frequency, sampleRate = 48000) {
  sampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const omega = 2 * Math.PI * clamp(finite(frequency, 1000), 0, sampleRate / 2) / sampleRate;
  const cos1 = Math.cos(omega);
  const sin1 = Math.sin(omega);
  const cos2 = Math.cos(2 * omega);
  const sin2 = Math.sin(2 * omega);
  let decibels = 0;
  for (const band of bands || []) {
    if (!finite(band.gain, 0)) continue;
    const { b0, b1, b2, a1, a2 } = coefficients(band, sampleRate);
    const numerator = (b0 + b1 * cos1 + b2 * cos2) ** 2 + (b1 * sin1 + b2 * sin2) ** 2;
    const denominator = (1 + a1 * cos1 + a2 * cos2) ** 2 + (a1 * sin1 + a2 * sin2) ** 2;
    decibels += 10 * Math.log10(Math.max(1e-30, numerator) / Math.max(1e-30, denominator));
  }
  return decibels;
}

function makeScheduler(onProgress) {
  let lastYield = now();
  let lastProgress = -1;
  return async (progress, force = false) => {
    if (onProgress && (force || progress - lastProgress >= 0.01)) {
      lastProgress = progress;
      onProgress(clamp(progress, 0, 1));
    }
    if (force || now() - lastYield > 12) {
      await nextFrame();
      lastYield = now();
    }
  };
}

export async function subtractNoise(channels, sampleRate, noise, report) {
  const profile = noise.profile;
  const amount = clamp(finite(noise.amount, 50), 0, 100) / 100;
  if (!noise.enabled || !profile || amount === 0) return channels;
  if (profile.sampleRate !== sampleRate) throw new Error('Learn a new noise profile for this audio sample rate.');
  const size = profile.fftSize;
  if (![512, 1024, 2048].includes(size) || !profile.power?.length) throw new Error('The noise profile is invalid.');
  const hop = size / 4;
  const bins = size / 2 + 1;
  const plan = fftPlan(size);
  const length = channels[0].length;
  const frameCount = Math.ceil((length + size - hop) / hop);
  const real = new Float64Array(size);
  const imaginary = new Float64Array(size);
  const normalization = new Float32Array(length);
  const outputs = channels.map(() => new Float32Array(length));
  // Padding on both sides and per-sample overlap normalization preserve endpoint levels.
  for (let channelIndex = 0; channelIndex < channels.length; channelIndex++) {
    const source = channels[channelIndex];
    const output = outputs[channelIndex];
    const noisePower = profile.power[Math.min(channelIndex, profile.power.length - 1)];
    if (noisePower.length !== bins) throw new Error('The noise profile spectrum is invalid.');
    if (noisePower.some(value => !Number.isFinite(value) || value < 0)) throw new Error('The noise profile spectrum is invalid.');
    const previousGain = new Float64Array(bins).fill(1);
    const rawGain = new Float64Array(bins);
    for (let frame = 0; frame < frameCount; frame++) {
      const start = frame * hop - size + hop;
      for (let i = 0; i < size; i++) {
        const position = start + i;
        real[i] = position >= 0 && position < length ? source[position] * plan.window[i] : 0;
        imaginary[i] = 0;
      }
      fft(real, imaginary, plan);
      for (let bin = 0; bin < bins; bin++) {
        const power = real[bin] * real[bin] + imaginary[bin] * imaginary[bin];
        // Power-spectrum subtraction with a small residual floor prevents hard gating.
        rawGain[bin] = Math.sqrt(Math.max(0.0064, 1 - 1.75 * amount * noisePower[bin] / Math.max(1e-24, power)));
      }
      for (let bin = 0; bin < bins; bin++) {
        // Mild frequency/time smoothing reduces isolated "musical noise" artifacts.
        const target = (rawGain[Math.max(0, bin - 1)] + 2 * rawGain[bin] + rawGain[Math.min(bins - 1, bin + 1)]) / 4;
        const gain = previousGain[bin] = 0.35 * previousGain[bin] + 0.65 * target;
        real[bin] *= gain;
        imaginary[bin] *= gain;
        if (bin > 0 && bin < size / 2) {
          real[size - bin] *= gain;
          imaginary[size - bin] *= gain;
        }
      }
      fft(real, imaginary, plan, true);
      for (let i = 0; i < size; i++) {
        const position = start + i;
        if (position < 0 || position >= length) continue;
        output[position] += real[i] * plan.window[i];
        if (channelIndex === 0) normalization[position] += plan.window[i] * plan.window[i];
      }
      if (frame % 8 === 0) await report((channelIndex + frame / frameCount) / channels.length);
    }
    for (let i = 0; i < length; i++) {
      output[i] /= Math.max(1e-12, normalization[i]);
      if (!Number.isFinite(output[i])) throw new Error('Noise processing produced invalid audio levels. Import an audio file with lower levels.');
      if (i % 16384 === 0) await report((channelIndex + 0.99) / channels.length);
    }
  }
  await report(1);
  return outputs;
}

export async function equalize(channels, sampleRate, equalizer, report, memory = {}) {
  const active = equalizer.enabled ? (equalizer.bands || []).filter(band => Math.abs(finite(band.gain, 0)) > 1e-6) : [];
  if (!active.length) return;
  const filters = active.map(band => coefficients(band, sampleRate));
  const length = channels[0].length;
  for (let channelIndex = 0; channelIndex < channels.length; channelIndex++) {
    const channel = channels[channelIndex];
    const states = (memory.filters ??= [])[channelIndex] ??= filters.map(() => [0, 0]);
    for (let offset = 0; offset < length; offset += 4096) {
      const end = Math.min(length, offset + 4096);
      for (let i = offset; i < end; i++) {
        let sample = channel[i];
        for (let filterIndex = 0; filterIndex < filters.length; filterIndex++) {
          const { b0, b1, b2, a1, a2 } = filters[filterIndex];
          const state = states[filterIndex];
          const result = b0 * sample + state[0];
          state[0] = b1 * sample - a1 * result + state[1];
          state[1] = b2 * sample - a2 * result;
          sample = result;
        }
        if (!Number.isFinite(sample) || Math.abs(sample) > FLOAT32_MAX) throw new Error('The EQ produced invalid audio levels. Reduce its gain.');
        channel[i] = sample;
      }
      await report((channelIndex + end / Math.max(1, length)) / channels.length);
    }
  }
}

function compressorReduction(inputDb, threshold, ratio, knee) {
  const above = inputDb - threshold;
  const slope = 1 / ratio - 1;
  if (knee > 0 && above > -knee / 2 && above < knee / 2) return slope * (above + knee / 2) ** 2 / (2 * knee);
  return above > 0 ? slope * above : 0;
}

export async function compress(channels, sampleRate, compressor, report, memory = {}) {
  if (!compressor.enabled) return;
  const threshold = clamp(finite(compressor.threshold, -24), -60, 0);
  const ratio = clamp(finite(compressor.ratio, 3), 1, 20);
  const knee = clamp(finite(compressor.knee, 12), 0, 40);
  const makeup = Math.pow(10, clamp(finite(compressor.makeup, 0), -24, 24) / 20);
  const attack = Math.exp(-1 / (sampleRate * clamp(finite(compressor.attack, 10), 0.1, 500) / 1000));
  const release = Math.exp(-1 / (sampleRate * clamp(finite(compressor.release, 150), 5, 3000) / 1000));
  const length = channels[0].length;
  let reduction = memory.reduction ?? 0;
  // A shared gain envelope maintains stereo image and channel balance.
  for (let offset = 0; offset < length; offset += 4096) {
    const end = Math.min(length, offset + 4096);
    for (let i = offset; i < end; i++) {
      let peak = 0;
      for (const channel of channels) peak = Math.max(peak, Math.abs(channel[i]));
      const desired = compressorReduction(20 * Math.log10(Math.max(1e-12, peak)), threshold, ratio, knee);
      const coefficient = desired < reduction ? attack : release;
      reduction = coefficient * reduction + (1 - coefficient) * desired;
      const gain = makeup * Math.pow(10, reduction / 20);
      for (const channel of channels) {
        const result = channel[i] * gain;
        if (!Number.isFinite(result) || Math.abs(result) > FLOAT32_MAX) throw new Error('The compressor produced invalid audio levels. Reduce its makeup gain.');
        channel[i] = result;
      }
    }
    await report(end / Math.max(1, length));
  }
  memory.reduction = reduction;
}

export function normalizedCuts(cuts, sampleRate, length) {
  const intervals = (cuts || []).map(cut => ({
    start: clamp(Math.floor(finite(cut.start, 0) * sampleRate), 0, length),
    end: clamp(Math.ceil(finite(cut.end, 0) * sampleRate), 0, length),
    fadeIn: Math.round(clamp(finite(cut.fadeIn, 0), 0, 10) * sampleRate),
    fadeOut: Math.round(clamp(finite(cut.fadeOut, 0), 0, 10) * sampleRate),
  })).filter(cut => cut.end > cut.start).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const interval of intervals) {
    const previous = merged[merged.length - 1];
    if (previous && interval.start <= previous.end) {
      if (interval.start === previous.start) previous.fadeOut = Math.max(previous.fadeOut, interval.fadeOut);
      if (interval.end > previous.end) {
        previous.end = interval.end;
        previous.fadeIn = interval.fadeIn;
      } else if (interval.end === previous.end) previous.fadeIn = Math.max(previous.fadeIn, interval.fadeIn);
    } else merged.push({ ...interval });
  }
  return merged;
}

async function removeCuts(channels, sampleRate, cuts, report) {
  const length = channels[0].length;
  const intervals = normalizedCuts(cuts, sampleRate, length);
  if (!intervals.length) return channels;
  const outputLength = length - intervals.reduce((total, cut) => total + cut.end - cut.start, 0);
  const outputs = channels.map(() => new Float32Array(outputLength));
  let sourceStart = 0;
  let destination = 0;
  let previousFade = 0;
  for (let segment = 0; segment <= intervals.length; segment++) {
    const nextCut = intervals[segment];
    const sourceEnd = nextCut ? nextCut.start : length;
    const nextFade = nextCut ? nextCut.fadeOut : 0;
    for (let offset = sourceStart; offset < sourceEnd; offset += 8192) {
      const end = Math.min(sourceEnd, offset + 8192);
      for (let i = offset; i < end; i++) {
        let gain = 1;
        if (previousFade) gain = Math.min(gain, (i - sourceStart) / Math.max(1, previousFade - 1));
        if (nextFade) gain = Math.min(gain, (sourceEnd - 1 - i) / Math.max(1, nextFade - 1));
        for (let channel = 0; channel < channels.length; channel++) outputs[channel][destination] = channels[channel][i] * gain;
        destination++;
      }
      await report(destination / Math.max(1, outputLength));
    }
    if (nextCut) {
      sourceStart = nextCut.end;
      previousFade = nextCut.fadeIn;
    }
  }
  await report(1);
  return outputs;
}

/**
 * Render a processed copy. Marked split intervals are removed; fadeOut tapers the
 * kept audio before each interval and fadeIn tapers the kept audio after it.
 * Rendering yields regularly so mobile controls and progress updates stay usable.
 */
export async function renderAudio(channels, sampleRate, cuts = [], effects = defaults(), onProgress) {
  const length = validateAudio(channels, sampleRate);
  const settings = defaults();
  const noise = { ...settings.noise, ...effects?.noise };
  const eq = { ...settings.eq, ...effects?.eq };
  eq.bands = (eq.bands || []).map(band => ({ ...band }));
  const compressor = { ...settings.compressor, ...effects?.compressor };
  const schedule = makeScheduler(onProgress);
  await schedule(0, true);
  // Spectral processing already creates a fresh output; avoid another full-size
  // copy of long recordings in a phone's constrained browser memory.
  const needsNoise = noise.enabled && noise.profile && clamp(finite(noise.amount, 50), 0, 100) > 0;
  let output = needsNoise ? channels : channels.map(() => new Float32Array(length));
  for (let offset = 0; offset < length; offset += 65536) {
    const end = Math.min(length, offset + 65536);
    for (let channel = 0; channel < channels.length; channel++) {
      const source = channels[channel];
      for (let i = offset; i < end; i++) {
        if (!Number.isFinite(source[i]) || Math.abs(source[i]) > FLOAT32_MAX) throw new Error('The audio contains invalid samples. Import the file again.');
      }
      if (!needsNoise) output[channel].set(source.subarray ? source.subarray(offset, end) : source.slice(offset, end), offset);
    }
    await schedule(0.04 * end / Math.max(1, length));
  }
  output = await subtractNoise(output, sampleRate, noise, progress => schedule(0.04 + progress * 0.56));
  await schedule(0.60);
  await equalize(output, sampleRate, eq, progress => schedule(0.60 + progress * 0.20));
  await schedule(0.80);
  await compress(output, sampleRate, compressor, progress => schedule(0.80 + progress * 0.12));
  await schedule(0.92);
  output = await removeCuts(output, sampleRate, cuts, progress => schedule(0.92 + progress * 0.08));
  await schedule(1, true);
  return output;
}

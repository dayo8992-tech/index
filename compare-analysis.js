import {
  buildPlan, planSmokeReviews, preprocessRGBA, readCandidates, selectDetections,
  tileThreshold, SMOKE_MATCH_IOU,
} from './detection-core.js';

export {tileThreshold, SMOKE_MATCH_IOU};

const resource = name => window.videoAssets?.[name] || new URL(name, import.meta.url).href;

// Pin the two trained checkpoints independently of filenames and browser caches.
const signatures = {
  V1: '3306d88b435d373153ac389cfaae0c93415cf5e85f6ca67dad19a0813415df16',
  V3: '7507804b583915a2bbc9780de222e3e0b2e313ee840f337ba40c34a6b1d4e81e',
};
const cache = new Map();
async function readWeights(id, progress) {
  const file = 'Model-' + id.toLowerCase() + '.onnx';
  const manifest = 'model-info-' + id.toLowerCase() + '.json';
  async function fetchFile(name) {
    const res = await fetch(resource(name));
    if (!res.ok) throw new Error(name + ' 파일을 불러오지 못했습니다. HTTP ' + res.status);
    return res;
  }
  const info = await (await fetchFile(manifest)).json();
  if (info.file !== file || info.onnx_sha256 !== signatures[id] ||
      info.classes?.join(',') !== 'flame,smoke' || info.input?.shape?.join(',') !== '1,3,640,640' ||
      info.output?.shape?.join(',') !== '1,6,8400') {
    throw new Error(manifest + ' 정보가 지정된 모델과 일치하지 않습니다.');
  }
  const reader = (await fetchFile(file)).body.getReader();
  const bytes = new Uint8Array(info.onnx_bytes);
  let offset = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    if (offset + value.length > bytes.length) throw new Error(file + ' 파일 크기를 확인해 주세요.');
    bytes.set(value, offset);
    offset += value.length;
    progress(Math.round(offset / bytes.length * 100));
  }
  if (offset !== bytes.length) throw new Error(file + ' 파일을 다시 올려 주세요. 파일 크기가 다릅니다.');
  if (globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest, x => x.toString(16).padStart(2, '0')).join('');
    if (hash !== signatures[id]) throw new Error(file + ' 검증에 실패했습니다. 파일과 캐시를 확인해 주세요.');
  }
  return {bytes, info, wasmBytes:window.videoAssets?.wasmBytes};
}

// Helpers receive copies of the validated buffer. No extra model downloads.
export async function loadDetector(id, progress, maxClients) {
  if (!cache.has(id)) {
    cache.set(id, readWeights(id, progress).catch(error => {cache.delete(id); throw error;}));
  }
  const assets = await cache.get(id);
  progress(100);
  return new Detector(assets, maxClients);
}

class InferenceClient {
  constructor(assets) {
    this.worker = new Worker(resource('compare-worker.js'), {type: 'module'});
    this.ready = new Promise((resolve, reject) => {
      this.cancel = reject;
      this.worker.onmessage = ({data}) => {
        if (data.type === 'ready') {
          if (data.protocol !== 'compare-v1-v3') {
            reject(new Error('추론 파일의 버전을 확인해 주세요.'));
          } else {
            this.available = true;
            resolve(data.info);
          }
        } else if (data.type === 'error') {
          const failure = new Error(data.message);
          if (data.phase === 'init') reject(failure);
          else this.pending?.reject(failure);
          this.pending = null;
        } else if (data.type === 'result' && this.pending?.id === data.id) {
          this.pending.resolve(data);
          this.pending = null;
        }
      };
      this.worker.onerror = event => {
        event.preventDefault();
        const failure = new Error('추론 실행 파일을 읽을 수 없습니다. 모델과 vendor 폴더를 확인해 주세요.');
        this.available = false;
        this.pending?.reject(failure);
        this.pending = null;
        reject(failure);
      };
    });
    this.worker.postMessage({type:'init', ...assets});
  }

  async infer(id, region, source) {
    const pixels = source.getImageData(region.x, region.y, region.width, region.height);
    const {input, transform} = preprocessRGBA(pixels.data, region.width, region.height);
    const response = await new Promise((resolve, reject) => {
      this.pending = {id, resolve, reject};
      this.worker.postMessage({type: 'infer', id, passIndex: region.index, input}, [input.buffer]);
    });
    return {region, transform, candidates: readCandidates(response.data, response.dims)};
  }

  close() {
    this.cancel(new DOMException('Closed', 'AbortError'));
    this.pending?.reject(new DOMException('Closed', 'AbortError'));
    this.worker.terminate();
    this.available = false;
  }
}

class Detector {
  constructor(assets, maxClients) {
    this.assets = assets;
    this.maxClients = maxClients;
    const first = new InferenceClient(assets);
    this.clients = [first];
    this.ready = first.ready;
    this.id = 0;
    this.canvas = document.createElement('canvas');
    this.context = this.canvas.getContext('2d', {willReadFrequently: true});
  }

  // Keep one session on small devices. Independent crops can use idle cores on desktops.
  enableTiles() {
    if (this.startedHelpers) return;
    this.startedHelpers = true;
    const cores = navigator.hardwareConcurrency || 2;
    const memory = navigator.deviceMemory || 4;
    const limit = Math.min(this.maxClients, memory >= 8 && cores >= 12 ? 3 : memory >= 4 && cores >= 8 ? 2 : 1);
    for (let i = 1; i < limit; i++) {
      try {
        const client = new InferenceClient(this.assets);
        this.clients.push(client);
        client.ready.catch(() => client.close());
      } catch {
        break;
      }
    }
  }

  async scan(video, settings, signal, report) {
    const width = video.videoWidth, height = video.videoHeight;
    const plan = buildPlan(width, height, {mode: settings.mode});
    if (plan.tileCount) this.enableTiles();
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.context.drawImage(video, 0, 0, width, height);
    const outputs = [];
    const id = ++this.id;
    const process = async regions => {
      let offset = 0;
      while (offset < regions.length) {
        signal.throwIfAborted();
        const available = this.clients.filter(c => c.available);
        if (!available.length) throw new Error('모델을 다시 불러와 주세요.');
        const batch = regions.slice(offset, offset + available.length);
        report(outputs.length, plan.passes.length, batch[0].type);
        const jobs = batch.map((region, i) => available[i].infer(id, region, this.context));
        const settled = await Promise.allSettled(jobs);
        signal.throwIfAborted();
        for (const result of settled) {
          if (result.status === 'rejected') throw result.reason;
          outputs.push(result.value);
        }
        offset += batch.length;
      }
    };
    await process(plan.passes);
    const reviews = planSmokeReviews(outputs);
    plan.passes.push(...reviews);
    await process(reviews);
    signal.throwIfAborted();
    const detections = selectDetections(outputs, settings.confidence, .5).map(d => ({
      classId: d.classId,
      score: d.score,
      box: d.box,
      source: plan.passes[d.passIndex].type,
      pass: d.passIndex,
      sources: d.sources,
      tileScore: d.tileScore,
    }));
    return {detections, tileCount: plan.tileCount, reviews: reviews.length};
  }

  close() {
    for (const client of this.clients) client.close();
  }
}

export class InspectionLog {
  constructor(duration, settings) {
    this.interval = settings.interval;
    this.duration = duration;
    this.length = Math.max(1, Math.ceil(duration / settings.interval - .000001));
    this.entries = new Map();
    this.hits = [0, 0];
    this.longest = [0, 0];
    this.totalMs = 0;
    this.next = 0;
  }

  index(seconds) {
    return Math.min(this.length - 1, Math.max(0, Math.floor(seconds / this.interval + 1e-6)));
  }

  time(index) {
    return Math.round(index * this.interval * 1000) / 1000;
  }

  add(index, result) {
    if (this.entries.has(index)) return;
    result.time = this.time(index);
    result.best = [null, null];
    result.count = [0, 0];
    result.run = [0, 0];
    for (const detection of result.detections) {
      const id = detection.classId;
      result.count[id]++;
      if (!result.best[id] || detection.score > result.best[id].score) result.best[id] = detection;
    }
    this.entries.set(index, result);
    this.totalMs += result.ms;
    // Seeking can fill a gap between two runs. Only update the affected suffix.
    for (const id of [0, 1]) {
      if (!result.best[id]) continue;
      this.hits[id]++;
      let length = this.entries.get(index - 1)?.run[id] || 0;
      for (let i = index; this.entries.get(i)?.best[id]; i++) {
        this.entries.get(i).run[id] = ++length;
      }
      this.longest[id] = Math.max(this.longest[id], length);
    }
    while (this.entries.has(this.next)) this.next++;
  }

  get complete() {return this.entries.size === this.length;}
  sorted() {return Array.from(this.entries.values()).sort((a, b) => a.time - b.time);}
}

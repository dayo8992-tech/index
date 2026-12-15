const resource = name => window.videoAssets?.[name] || new URL(name, import.meta.url).href;
const $ = id => document.getElementById(id);
const kinds = [
  {key: 'fire', name: '불꽃', color: '#ed6934', code: 'flame'},
  {key: 'smoke', name: '연기', color: '#3b68dc', code: 'smoke'},
];
const sourceText = {full: '전체', tile: '분할', 'smoke-review': '재검사'};
const video = $('video');
const trackCursor = document.createElement('i');
trackCursor.className = 'cursor';
trackCursor.hidden = true;
$('timeline').append(trackCursor);

function showError(message, retry = false) {
  $('message').textContent = message;
  $('retry').hidden = !retry;
  $('error').hidden = false;
}

const {loadDetector, InspectionLog, tileThreshold, SMOKE_MATCH_IOU} = await import(resource('compare-analysis.js'))
  .catch(error => {
    showError('영상 분석 파일을 찾지 못했습니다. compare-analysis.js와 detection-core.js를 확인해 주세요.');
    throw error;
  });

function clock(seconds, tenths = false) {
  const total = Math.max(0, Math.floor((seconds || 0) * 10 + .00001));
  const pair = n => String(n).padStart(2, '0');
  const hours = Math.floor(total / 36000);
  return (hours ? pair(hours) + ':' : '') + pair(Math.floor(total / 600) % 60)
    + ':' + pair(Math.floor(total / 10) % 60) + (tenths ? '.' + total % 10 : '');
}

function percent(score) {
  return (score * 100).toFixed(1) + '%';
}

function status(kind, text) {
  $('status').className = kind;
  $('modelText').textContent = text;
}

let view = 'V3';
const allIds = ['V1','V3'];
const isPair = () => view === 'both';
const activeIds = () => isPair() ? allIds : [view];
const viewName = () => activeIds().join(' + ');
let detectors = {}, models, clip, job, frameRequest = 0, generation = 0;
let scrubbing = false, resumeAfterSeek = false, renderedIndex = -1;
let lanes = [];

function updatePanels() {
  const paired = isPair();
  document.body.classList.toggle('dual', paired);
  $('split').hidden = !paired || !clip?.log;
  $('readModel').textContent = viewName();
  $('diffCount').textContent = '불꽃 또는 연기 탐지 여부가 다른 시점을 확인할 수 있습니다.';
  $('differences').hidden = !paired;
  $('diffNext').disabled = true;
  for (const el of document.querySelectorAll('[data-view]')) {
    el.setAttribute('aria-pressed', String(view === el.dataset.view));
  }
  setupTracks();
  renderBoxes();
}

function changeView(next) {
  if (next === view) return;
  const prev = clip?.log;
  const index = prev ? currentIndex() : 0;
  const ended = clip?.ended || video.ended;
  const playing = clip?.playing;
  stopWork();
  cancelPlayback();
  view = next;
  if (prev) {
    clip.log = clip.logs[view];
    clip.playPromise = null;
    clip.ended = false;
    clip.preview = clip.cursor = ended ? 0 : index;
    video.currentTime = clip.log.time(clip.preview);
    setPlayState(Boolean(playing || (ended && !clip.log.complete)));
  }
  renderedIndex = -1;
  updatePanels();
  refreshLog();
  showDetection(null);
  initialize();
  update();
}

function closeDetectors() {
  for (const detector of Object.values(detectors)) detector.close();
  detectors = {};
}

async function initialize() {
  const token = ++generation;
  const ids = activeIds();
  $('error').hidden = true;
  stopWork();
  closeDetectors();
  models = null;
  const version = document.querySelector('.version');
  version.textContent = 'YOLO26n';
  version.title = '';
  const percentLoaded = Object.fromEntries(ids.map(id => [id, 0]));
  status('loading', viewName() + ' 준비 중');
  try {
    const ready = await Promise.all(ids.map(async id => {
      try {
        const detector = await loadDetector(id, value => {
          if (token !== generation) return;
          percentLoaded[id] = value;
          const pct = Math.round(Object.values(percentLoaded).reduce((s,n)=>s+n,0)/ids.length);
          status('loading', viewName() + (pct < 100 ? ' 로드 ' + pct + '%' : ' 초기화 중'));
        }, ids.length === 1 ? 3 : (navigator.hardwareConcurrency >= 12 && navigator.deviceMemory >= 8 ? 2 : 1));
        if (token !== generation) {
          detector.ready.catch(() => {});
          detector.close();
          return;
        }
        detectors[id] = detector;
        return [id, await detector.ready];
      } catch (error) {
        throw new Error(id + ' · ' + error.message);
      }
    }));
    if (token !== generation) return;
    models = Object.fromEntries(ready);
    version.textContent = 'YOLO26n · ' + ids.map(id => id + ' (E' + models[id].best_epoch + ')').join(' / ');
    version.title = ids.map(id => id + ' · SHA-256 ' + models[id].onnx_sha256).join('\n');
    status('ready', viewName() + ' 준비 완료');
    if (clip?.log) {
      clip.preview = currentIndex();
      update();
    }
  } catch (error) {
    if (token !== generation) return;
    generation++;
    closeDetectors();
    status('failed', '모델 오류');
    showError(error.message, true);
    if (clip) pause();
  }
}

function readSettings() {
  return {
    mode: document.querySelector('input[name=mode]:checked').value,
    interval: Number($('interval').value),
    confidence: Number($('threshold').value) / 100,
  };
}

function settingsChanged() {
  const values = readSettings();
  $('thresholdLabel').textContent = $('threshold').value + '%';
  $('threshold').style.setProperty('--pct', (Number($('threshold').value) - 5) / .9 + '%');
  const tiled = values.mode === 'tiled';
  const small = clip?.log && Math.max(video.videoWidth, video.videoHeight) <= 640;
  $('policy').textContent = !tiled ? '전체 화면만 검사합니다. 재생 대기 시간이 짧아집니다.'
    : small ? '640px 이내 영상은 전체 화면만 검사합니다.'
    : '분할 후보 ' + Math.round(tileThreshold(values.confidence) * 100) + '% 이상 · 연기 재검사 '
      + $('threshold').value + '% 이상';
  const changed = clip?.log && Object.keys(values).some(key => values[key] !== clip.settings[key]);
  $('changes').hidden = !changed;
  if (changed && clip.playing) pause();
}

function stopWork() {
  job?.controller.abort();
}

function cancelPlayback() {
  cancelAnimationFrame(frameRequest);
  frameRequest = 0;
  video.pause();
}

function setPlayState(active) {
  if (clip) clip.playing = active;
  $('play').querySelector('use').setAttribute('href', active ? '#i-pause' : '#i-play');
  $('play').setAttribute('aria-label', active ? '일시정지' : '재생');
}

function resetMedia() {
  cancelPlayback();
  stopWork();
  if (clip) {
    clip.events.abort();
    for (const element of [video, clip.decoder]) {
      element.removeAttribute('src');
      element.load();
    }
    URL.revokeObjectURL(clip.url);
  }
  clip = null;
  $('split').hidden = true;
  scrubbing = false;
  renderedIndex = -1;
  document.body.classList.remove('has-file');
  $('drop').hidden = false;
  video.hidden = $('overlay').hidden = $('buffer').hidden = $('endMark').hidden = true;
  $('filename').textContent = '검사 영상';
  $('dimensions').textContent = '';
  $('current').textContent = $('duration').textContent = '00:00';
  $('seek').value = 0;
  $('seek').style.setProperty('--pct', '0%');
  for (const id of ['back','play','next','snapshot','fullscreen','seek','csv','json']) $(id).disabled = true;
  setPlayState(false);
  settingsChanged();
  refreshLog();
  showDetection(null);
}

function mediaError() {
  return new Error('동영상을 읽지 못했습니다. 브라우저에서 재생되는 MP4(H.264) 또는 WebM 파일을 선택해 주세요.');
}

// The hidden decoder never moves the on-screen playhead. A seek must finish before reading pixels.
function waitMedia(element, event, signal) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const timer = setTimeout(() => finish(new Error('영상 읽기 시간이 초과됐습니다. 파일을 다시 열어 주세요.')), 45000);
    const abort = () => finish(new DOMException('Cancelled', 'AbortError'));
    function finish(error) {
      clearTimeout(timer);
      listeners.abort();
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    }
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, {once:true});
    element.addEventListener(event, () => finish(), {once:true, signal:listeners.signal});
    element.addEventListener('error', () => finish(mediaError()), {once:true, signal:listeners.signal});
  });
}

async function seekTo(element, seconds, signal) {
  signal.throwIfAborted();
  if (element.error) throw mediaError();
  if (element.seeking || Math.abs(element.currentTime - seconds) > .0001) {
    const positioned = waitMedia(element, 'seeked', signal);
    element.currentTime = seconds;
    await positioned;
  }
  signal.throwIfAborted();
  if (element.readyState < 2) await waitMedia(element, 'loadeddata', signal);
}

async function openVideo(file) {
  if (!file) return;
  if (!file.size || (!file.type.startsWith('video/') && !/\.(mp4|webm|mov|m4v|mkv|avi|ogv)$/i.test(file.name))) {
    showError('재생할 수 있는 동영상 파일을 선택해 주세요.');
    return;
  }
  resetMedia();
  if ($('status').className !== 'failed') $('error').hidden = true;
  const source = {
    file, url: URL.createObjectURL(file), decoder: document.createElement('video'),
    events: new AbortController(), log: null, playing: false, preview: null,
  };
  clip = source;
  const signal = source.events.signal;
  document.body.classList.add('has-file');
  $('filename').textContent = file.name;
  $('filename').title = file.name;
  $('drop').hidden = true;
  $('buffer').hidden = false;
  $('bufferText').textContent = '영상 여는 중';
  try {
    await Promise.all([video, source.decoder].map(element => {
      element.muted = true;
      element.playsInline = true;
      element.preload = 'auto';
      const loaded = waitMedia(element, 'loadeddata', signal);
      element.src = source.url;
      element.load();
      return loaded;
    }));
    if (source !== clip) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth || !video.videoHeight) {
      throw new Error('재생 길이와 해상도를 확인할 수 있는 동영상을 사용해 주세요.');
    }
    source.duration = video.duration;
    source.width = video.videoWidth;
    source.height = video.videoHeight;
    $('dimensions').textContent = source.width + ' × ' + source.height;
    $('duration').textContent = clock(source.duration, source.duration < 10);
    $('seek').max = source.duration;
    video.hidden = $('overlay').hidden = false;
    for (const id of ['back','play','next','fullscreen','seek']) $(id).disabled = false;
    video.addEventListener('error', () => {
      if (clip !== source) return;
      resetMedia();
      showError(mediaError().message);
    }, {signal});
    startOver();
  } catch (error) {
    if (source !== clip || signal.aborted) return;
    resetMedia();
    showError(error.message);
  }
}

function startOver() {
  if (!clip?.duration) return;
  stopWork();
  cancelPlayback();
  clip.settings = readSettings();
  clip.logs = Object.fromEntries([...allIds,'both'].map(id=>[id,new InspectionLog(clip.duration,clip.settings)]));
  clip.log = clip.logs[view];
  // Independent runs for paired exports must not bridge unpaired time slots.
  clip.paired = Object.fromEntries(allIds.map(id=>[id,new InspectionLog(clip.duration,clip.settings)]));
  clip.differences = new Set();
  $('split').hidden = !isPair();
  clip.preview = 0;
  clip.cursor = 0;
  clip.ended = false;
  clip.playPromise = null;
  renderedIndex = -1;
  video.currentTime = 0;
  setPlayState($('status').className !== 'failed');
  settingsChanged();
  refreshLog();
  update();
}

function currentIndex() {
  return clip.log.index(video.currentTime);
}

function pause() {
  setPlayState(false);
  cancelPlayback();
  if (clip?.log) {
    clip.preview = null;
    update();
  }
}

function togglePlayback() {
  if (!clip?.log) return;
  if (clip.playing) return pause();
  if (!$('changes').hidden) revertSettings();
  setPlayState(true);
  if (clip.ended || video.ended) {
    const restart = clip.log.complete ? 0 : clip.log.next;
    jump(clip.log.time(restart), true);
  } else {
    update();
  }
}

function jump(seconds, play = false) {
  if (!clip?.log) return;
  cancelPlayback();
  const index = clip.log.index(seconds);
  clip.ended = false;
  clip.preview = index;
  clip.cursor = index;
  if (job && job.index !== index) stopWork();
  video.currentTime = clip.log.time(index);
  renderedIndex = -1;
  setPlayState(play);
  update();
}

function step(delta) {
  if (!clip?.log) return;
  const index = Math.min(clip.log.length - 1, Math.max(0, currentIndex() + delta));
  jump(clip.log.time(index));
}

function nextInspection() {
  if (!clip?.log || scrubbing || clip.log.complete) return null;
  const index = currentIndex();
  if (!clip.log.entries.has(index) && (clip.playing || clip.preview === index)) return index;
  if (!clip.playing) return null;
  clip.cursor = Math.max(index, clip.cursor);
  while (clip.log.entries.has(clip.cursor)) clip.cursor++;
  return clip.cursor < clip.log.length ? clip.cursor : clip.log.next;
}

function recordPair(source, index) {
  const logs = source.logs;
  if (logs.both.entries.has(index)) return;
  const [a, b] = allIds.map(id => logs[id].entries.get(index));
  if (!a || !b) return;
  // Only compare samples available for both models, even after arbitrary seeks and mode changes.
  const differences = [0,1].filter(i => !!a.best[i] !== !!b.best[i]);
  for (const id of allIds) {
    const entry = logs[id].entries.get(index);
    source.paired[id].add(index,{detections:entry.detections,ms:entry.ms,tileCount:entry.tileCount,reviews:entry.reviews});
  }
  logs.both.add(index, {detections:[], ms:a.ms+b.ms, differences});
  if (differences.length) source.differences.add(index);
}

async function pump() {
  if (!models || job) return;
  const index = nextInspection();
  if (index == null) return;
  const source = clip, log = source.log;
  const controller = new AbortController();
  const signal = controller.signal;
  const running = {index, controller, log, text:'영상 읽는 중'};
  job = running;
  const currentModels = models;
  const ids = activeIds().filter(id => !source.logs[id].entries.has(index));
  try {
    await seekTo(source.decoder, log.time(index), signal);
    signal.throwIfAborted();
    // Both detectors synchronously copy the same paused video frame before inference starts.
    const jobs = ids.map(async id => {
      const started = performance.now();
      const result = await detectors[id].scan(source.decoder, source.settings, signal, (count, total, kind) => {
        const phase = kind === 'smoke-review' ? '연기 재검사' : kind === 'tile' ? '분할 검사' : '전체 검사';
        running.text = id + ' ' + phase + ' ' + (count + 1) + '/' + total;
        if (source === clip && log === source.log && !signal.aborted) progressText();
      });
      result.ms = Math.round(performance.now() - started);
      return result;
    });
    const finished = await Promise.allSettled(jobs);
    signal.throwIfAborted();
    if (source !== clip || log !== source.log) return;
    const failure = finished.find(x => x.status === 'rejected');
    if (failure) throw failure.reason;
    ids.forEach((id, i) => {
      const series = source.logs[id];
      series.info = currentModels[id];
      series.add(index, finished[i].value);
    });
    recordPair(source, index);
    if (source.preview === index) source.preview = null;
    renderedIndex = -1;
    refreshLog();
  } catch (error) {
    if (!signal.aborted && source === clip && log === source.log) {
      setPlayState(false);
      source.preview = null;
      cancelPlayback();
      showError('검사를 중단했습니다. ' + error.message, true);
    }
  } finally {
    if (running === job) job = null;
    if (clip?.log) update();
  }
}

function resumeVideo() {
  if (!video.paused || clip.playPromise || video.seeking) return;
  const source = clip;
  const promise = video.play();
  source.playPromise = promise;
  promise.catch(error => {
    if (clip !== source || source.playPromise !== promise || error.name === 'AbortError') return;
    pause();
    showError('재생 버튼을 눌러 검사를 이어서 진행해 주세요.');
  }).finally(() => {
    if (source.playPromise === promise) source.playPromise = null;
  });
}

// Never advance into a time slot before its detection is available.
function update() {
  if (!clip?.log || scrubbing) return;
  const index = currentIndex();
  const result = clip.log.entries.get(index);
  if (clip.playing && !result) {
    video.pause();
    if (!video.seeking && video.currentTime - clip.log.time(index) > .025) {
      video.currentTime = clip.log.time(index);
    }
  }
  if (clip.playing && result && !video.ended) resumeVideo();
  if (renderedIndex !== index) {
    renderedIndex = index;
    showDetection(result);
    if (!isPair()) renderBoxes();
  }
  if (isPair()) renderPair();
  const seconds = video.currentTime;
  $('current').textContent = clock(seconds, clip.duration < 10 || clip.settings.interval < 1);
  $('seek').value = seconds;
  $('seek').style.setProperty('--pct', 100 * seconds / clip.duration + '%');
  moveCursor(seconds);
  $('endMark').hidden = !clip.ended;
  $('snapshot').disabled = !result || video.seeking || clip.capturing === true;
  $('back').disabled = index === 0;
  $('next').disabled = index >= clip.log.length - 1;
  pump();
  progressText();
  if (clip.playing && !frameRequest && !video.paused) {
    frameRequest = requestAnimationFrame(() => {
      frameRequest = 0;
      update();
    });
  }
}

function progressText() {
  if (!clip?.log) return;
  const log = clip.log;
  const running = job && job.log === log && !job.controller.signal.aborted;
  const waiting = !log.entries.has(currentIndex()) && (clip.playing || clip.preview != null);
  $('buffer').hidden = !waiting || scrubbing || $('status').className === 'failed';
  const currentJob = running ? clock(log.time(job.index), true) + ' · ' + job.text : '검사 준비 중';
  $('bufferText').textContent = models ? currentJob : '모델 준비 중';
  let text;
  if (log.complete) text = '검사 완료 · 기록을 클릭하면 해당 시점으로 이동합니다.';
  else if (running) text = currentJob;
  else if (clip.ended) text = '재생을 누르면 미검사 구간부터 이어집니다.';
  else if (!clip.playing) text = '일시정지';
  else text = models ? '분석 재생 중' : '모델 준비 중';
  const shown = log.entries.has(currentIndex()) ? clock(log.time(currentIndex()),true)+' 기준' : '';
  $('progressText').textContent = (isPair() && shown ? shown + ' · ' : '') + (running ? '검사 중 ' : '') + text;
}

function showDetection(result) {
  if (isPair()) {
    for (const key of allIds) {
      const row = result ? clip.paired[key].entries.get(currentIndex()) : null;
      for (const [i,kind] of kinds.entries()) {
        const node = $(kind.key + key);
        node.textContent = (row?.count[i] > 1 ? row.count[i]+'개 · ' : '') + pairedScore(row,i);
        node.title = row?.best[i] ? row.count[i]+'개 · '+sourceText[row.best[i].source]+' · 연속 '+row.run[i]+'회' : '';
      }
    }
    return;
  }
  $('sampleTime').textContent = result ? clock(result.time, true) + ' 기준'
    : clip?.log ? '검사 전' : '검사 대기';
  for (const [id, kind] of kinds.entries()) {
    const best = result?.best[id];
    $(kind.key + 'Score').textContent = best ? percent(best.score) : '—';
    $(kind.key + 'Source').textContent = best ? result.count[id] + '개 · ' + sourceText[best.source]
      : result ? '미탐지' : '';
    $(kind.key + 'Bar').style.width = (best?.score || 0) * 100 + '%';
    $(kind.key + 'Run').textContent = '연속 ' + (result?.run[id] || 0) + '회';
  }
}

function drawBoxes(ctx, result, scale, x, y, width, height, size) {
  if (!result || !$('boxes').checked) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.lineWidth = 2 * size;
  ctx.font = 'bold ' + (12 * size) + 'px "Malgun Gothic", sans-serif';
  ctx.textBaseline = 'middle';
  for (const detection of result.detections) {
    const kind = kinds[detection.classId];
    const [x1, y1, x2, y2] = detection.box.map(v => v * scale);
    ctx.strokeStyle = ctx.fillStyle = kind.color;
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    const label = kind.name + ' ' + percent(detection.score);
    const w = ctx.measureText(label).width + 12 * size, h = 22 * size;
    const left = Math.max(0, Math.min(x1, width - w));
    const top = Math.max(0, Math.min(y1 >= h ? y1 - h : y2 + h <= height ? y2 : y1, height - h));
    ctx.fillRect(left, top, w, h);
    ctx.fillStyle = 'white';
    ctx.fillText(label, left + 6 * size, top + h / 2);
  }
  ctx.restore();
}

function drawingSurface(canvas) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const ratio = Math.min(3, window.devicePixelRatio || 1);
  const w = Math.round(width * ratio), h = Math.round(height * ratio);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return {ctx, width, height};
}

function renderBoxes() {
  if (!clip?.log) return;
  if (isPair()) return renderPair();
  const {ctx, width, height} = drawingSurface($('overlay'));
  if (video.seeking || scrubbing) return;
  const scale = Math.min(width / clip.width, height / clip.height);
  const w = scale * clip.width, h = scale * clip.height;
  drawBoxes(ctx, clip.log.entries.get(currentIndex()), scale, (width - w) / 2,
    (height - h) / 2, w, h, width < 500 ? .85 : 1);
}

function pairedScore(row, classId) {
  const best = row?.best[classId];
  return best ? percent(best.score) : row ? '미탐지' : '—';
}

function renderPair() {
  if (!clip?.log || !isPair() || video.readyState < 2) return;
  const index = currentIndex();
  const inspected = !video.seeking && !scrubbing && clip.log.entries.has(index);
  for (const id of allIds) {
    const {ctx,width,height} = drawingSurface($('panel'+id));
    const scale = Math.min(width / clip.width, height / clip.height);
    const w = scale * clip.width, h = scale * clip.height;
    const left = (width-w)/2, top = (height-h)/2;
    ctx.drawImage(video,left,top,w,h);
    if (inspected) drawBoxes(ctx,clip.logs[id].entries.get(index),scale,left,top,w,h,width < 420 ? .83 : 1);
  }
}

function setupTracks() {
  $('tip').hidden = true;
  for (const lane of lanes) {
    lane.label.remove();
    lane.canvas.remove();
    lane.count.remove();
  }
  lanes = [];
  for (const [id,kind] of kinds.entries()) {
    for (const key of activeIds()) {
      const label = document.createElement('div');
      label.className = 'lane-label ' + kind.code;
      label.innerHTML = '<i></i>' + (isPair() ? '<b>' + key + '</b>' : '') + kind.name;
      const canvas = document.createElement('canvas');
      canvas.id = kind.key + (isPair() ? key : '') + 'Track';
      canvas.setAttribute('aria-label',key+' '+kind.name+' 점수 기록');
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = '0회';
      $('ruler').before(label,canvas,count);
      const at = event => {
        const bounds = canvas.getBoundingClientRect();
        return clip.log.index(clip.duration * (event.clientX - bounds.left) / bounds.width);
      };
      canvas.onclick = event => { if (clip?.log) jump(clip.log.time(at(event))); };
      canvas.onpointermove = event => {
        if (!clip?.log) return;
        const index = at(event);
        const inspected = clip.log.entries.has(index);
        const info = !inspected ? '검사 전' : isPair()
          ? kind.name + '　' + allIds.map(k => k + ' ' + pairedScore(clip.logs[k].entries.get(index),id)).join(' · ')
          : kinds.map((k,i) => k.name + ' ' + pairedScore(clip.log.entries.get(index),i)).join(' · ');
        const bounds = $('timeline').getBoundingClientRect();
        const tip = $('tip');
        tip.textContent = clock(clip.log.time(index), true) + '　' + info;
        tip.hidden = false;
        const x = Math.max(tip.offsetWidth / 2, Math.min(bounds.width - tip.offsetWidth / 2, event.clientX - bounds.left));
        tip.style.left = x + 'px';
        tip.style.top = canvas.offsetTop + 'px';
      };
      canvas.onpointerleave = () => { $('tip').hidden = true; };
      lanes.push({key,id,kind,label,canvas,count});
    }
  }
}

function drawHistory() {
  const log = clip?.log;
  for (const lane of lanes) {
    const {key,id,kind,canvas,count} = lane;
    const {ctx,width,height} = drawingSurface(canvas);
    ctx.fillStyle = '#e3e9f1';
    for (let tick = 1; tick < 20; tick++) ctx.fillRect(Math.round(tick * width / 20), 0, 1, height);
    count.textContent = '0회';
    if (!log) continue;
    const slot = log.interval * width / log.duration;
    const gap = slot >= 6 ? 1 : 0;
    let hits = 0;
    const rows = clip.logs[key].entries;
    for (const [index, record] of log.entries) {
      const x = width * record.time / log.duration;
      const box = rows.get(index).best[id];
      ctx.fillStyle = '#dee5ef';
      ctx.fillRect(x,0,Math.max(.75,slot-gap),height);
      if (!box) continue;
      hits++;
      ctx.fillStyle = kind.color;
      const h = Math.max(3,box.score * height);
      ctx.fillRect(x,height-h,Math.max(1,slot-gap),h);
    }
    count.textContent = hits.toLocaleString() + '회';
  }
  trackCursor.hidden = !log;
  if (log) moveCursor(video.currentTime);
}

function moveCursor(time) {
  const track = lanes[0].canvas;
  const x = track.offsetLeft + Math.min(1, time / clip.duration) * track.clientWidth;
  trackCursor.style.transform = 'translateX(' + x + 'px)';
}

function jumpToDifference() {
  if (!isPair() || !clip?.differences?.size) return;
  const after = currentIndex();
  const sorted = [...clip.differences].sort((a,b) => a-b);
  jump(clip.log.time(sorted.find(i => i > after) ?? sorted[0]));
}

function refreshLog() {
  const log = clip?.log;
  const count = log?.entries.size || 0;
  for (const [id, kind] of kinds.entries()) {
    $(kind.key + 'Max').textContent = '최장 ' + (log?.longest[id] || 0) + '회';

  }
  $('timeline').classList.toggle('active', !!log);
  $('progress').max = log?.length || 1;
  $('progress').value = count;
  $('progressCount').textContent = log ? count.toLocaleString() + ' / ' + log.length.toLocaleString() + '회' : '';
  if (isPair()) {
    const diffCount = clip?.differences?.size ?? 0;
    $('diffNext').disabled = !diffCount;
    $('diffCount').textContent = count ? '함께 검사한 ' + count.toLocaleString() + '회 중 불꽃·연기 탐지 여부가 다른 시점 ' + diffCount.toLocaleString() + '회'
      : '두 모델의 불꽃 또는 연기 탐지 여부가 다른 시점을 찾아봅니다.';
  }
  $('rate').textContent = count && !isPair() ? '시점당 평균 검사 ' + (log.totalMs / count / 1000).toFixed(2) + '초' : '';
  $('historyHint').textContent = log ? log.interval + '초 간격 · 색 막대는 최고 점수, 회색은 미탐지, 옅은 배경은 검사 전입니다.'
    : '검사 시점별 최고 점수가 표시됩니다.';
  if (!log) $('progressText').textContent = '동영상을 열면 자동으로 검사를 시작합니다.';
  $('csv').disabled = $('json').disabled = !count;
  Array.from($('ruler').children).forEach((node, index) => {
    node.textContent = log ? clock(log.duration * index / 4, log.duration < 10)
      : index === 0 || index === 4 ? '00:00' : '';
  });
  drawHistory();
}

function download(blob, suffix, source = clip) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = source.file.name.replace(/\.[^.]+$/, '') + '-' + suffix;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function saveCSV() {
  const ids = activeIds();
  const headers = ['영상시각(초)','검사 방식','간격(초)','기준(%)'];
  for (const id of ids) {
    headers.push(...['불꽃개수','불꽃최고점수(%)','불꽃연속횟수','연기개수','연기최고점수(%)','연기연속횟수','검사시간(ms)','분할횟수','연기재검사횟수'].map(h => id+' '+h));
  }
  if (isPair()) headers.push('탐지 여부 차이');
  const lines = [headers.join(',')];
  for (const row of clip.log.sorted()) {
    const values = [row.time,clip.settings.mode,clip.log.interval,Math.round(clip.settings.confidence*100)];
    const index = clip.log.index(row.time);
    for (const key of ids) {
      const entry = (isPair() ? clip.paired : clip.logs)[key].entries.get(index);
      for (const id of [0,1]) {
        values.push(entry.count[id],entry.best[id] ? (entry.best[id].score*100).toFixed(2) : '',entry.run[id]);
      }
      values.push(entry.ms,entry.tileCount,entry.reviews);
    }
    if (isPair()) values.push(row.differences.map(i=>kinds[i].name).join('+') || '동일');
    lines.push(values.join(','));
  }
  download(new Blob(['\uFEFF',lines.join('\r\n')], {type:'text/csv;charset=utf-8'}), ids.join('-')+'-detections.csv');
}

function saveJSON() {
  const log = clip.log;
  const ids = activeIds();
  const info = key => {
    const meta = clip.logs[key].info;
    return {id:key,model:meta.name,model_sha256:meta.onnx_sha256,model_version:meta.version,best_epoch:meta.best_epoch};
  };
  const detail = row => ({
    analysis_ms:row.ms,tile_count:row.tileCount,smoke_reviews:row.reviews,
    consecutive_samples:{flame:row.run[0],smoke:row.run[1]},
    detections:row.detections.map(d=>({
      class_name:kinds[d.classId].code,score:d.score,source:d.source,box_xyxy:d.box,
      pass_index:d.pass,source_passes:d.sources,tile_score:d.tileScore,
    })),
  });
  const data = {
    version:'video-v1-v3',view,
    ...(isPair() ? {models:ids.map(info),different_samples:clip.differences.size} : info(view)),
    video:{name:clip.file.name,width:clip.width,height:clip.height,duration_seconds:clip.duration},
    settings:{mode:clip.settings.mode,interval_seconds:log.interval,confidence:clip.settings.confidence,
      tile_minimum:tileThreshold(clip.settings.confidence),nms_iou:.5,smoke_match_iou:SMOKE_MATCH_IOU},
    inspected:log.entries.size,total:log.length,complete:log.complete,
    ...(!isPair() ? {longest_consecutive_samples:{flame:log.longest[0],smoke:log.longest[1]}} : {}),
    samples:log.sorted().map(row => {
      const index = log.index(row.time);
      return {time_seconds:row.time,...(isPair() ? {
        V1:detail(clip.paired.V1.entries.get(index)),V3:detail(clip.paired.V3.entries.get(index)),
        different_presence:row.differences.map(i=>kinds[i].code),
      } : detail(row))};
    }),
  };
  download(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),ids.join('-')+'-detections.json');
}

async function snapshot() {
  if (!clip?.log || clip.capturing) return;
  const source = clip, log = clip.log, ids = activeIds(), index = currentIndex();
  const row = log.entries.get(index);
  if (!row) return;
  const rows = ids.map(id => source.logs[id].entries.get(index));
  source.capturing = true;
  pause();
  const target = document.createElement('video');
  try {
    target.muted = true;
    target.playsInline = true;
    target.preload = 'auto';
    const signal = source.events.signal;
    const loaded = waitMedia(target,'loadeddata',signal);
    target.src = source.url;
    await loaded;
    await seekTo(target,row.time,signal);
    if (source !== clip || source.log !== log) return;
    const canvas = document.createElement('canvas');
    const width = source.width, height = source.height;
    const unit = Math.max(1,Math.min(width/850,height/480));
    const banner = ids.length === 2 ? Math.ceil(unit*35) : 0;
    canvas.width = width * ids.length;
    canvas.height = height + banner;
    const ctx = canvas.getContext('2d');
    ids.forEach((id,i) => {
      const x = width*i;
      ctx.drawImage(target,x,banner);
      if (banner) {
        ctx.fillStyle = '#121e34';
        ctx.fillRect(x,0,width,banner);
        ctx.fillStyle = 'white';
        ctx.font = 'bold '+(15*unit)+'px "Malgun Gothic",sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillText(id+'   '+clock(row.time,true)+'    불꽃 '+pairedScore(rows[i],0)+'    연기 '+pairedScore(rows[i],1),x+10*unit,banner/2,width-20*unit);
      }
      drawBoxes(ctx,rows[i],1,x,banner,width,height,unit);
    });
    const blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
    if (!blob) throw new Error('화면을 PNG 파일로 저장하지 못했습니다.');
    if (source === clip && source.log === log) download(blob,ids.join('-')+'-'+row.time.toFixed(1)+'s.png',source);
  } catch (error) {
    if (source === clip) showError(error.message);
  } finally {
    target.removeAttribute('src');
    target.load();
    source.capturing = false;
    if (source === clip) update();
  }
}

function revertSettings() {
  if (!clip?.log) return;
  const {mode, interval, confidence} = clip.settings;
  document.querySelector('input[value="' + mode + '"]').checked = true;
  $('interval').value = String(interval);
  $('threshold').value = String(Math.round(confidence * 100));
  settingsChanged();
}

$('open').onclick = $('drop').onclick = () => $('file').click();
$('file').onchange = event => {
  const file = event.target.files[0];
  event.target.value = '';
  openVideo(file);
};

document.addEventListener('dragover', event => {
  event.preventDefault();
  if (event.dataTransfer.types.includes('Files')) document.body.classList.add('drag');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) document.body.classList.remove('drag');
});
document.addEventListener('drop', event => {
  event.preventDefault();
  document.body.classList.remove('drag');
  openVideo(event.dataTransfer.files[0]);
});
$('dismiss').onclick = () => { $('error').hidden = true; };
$('retry').onclick = initialize;
$('play').onclick = video.onclick = togglePlayback;
$('back').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('boxes').onchange = renderBoxes;
$('snapshot').onclick = snapshot;
$('csv').onclick = saveCSV;
$('json').onclick = saveJSON;
$('apply').onclick = startOver;
$('revert').onclick = revertSettings;
$('threshold').oninput = settingsChanged;
$('interval').onchange = settingsChanged;
document.querySelectorAll('input[name=mode]').forEach(input => { input.onchange = settingsChanged; });
$('fullscreen').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if ($('player').requestFullscreen) await $('player').requestFullscreen();
    else showError('현재 브라우저에서 전체 화면을 지원하지 않습니다.');
  } catch {showError('전체 화면을 열지 못했습니다.');}
};
$('seek').oninput = () => {
  if (!clip?.log) return;
  if (!scrubbing) {
    resumeAfterSeek = clip.playing;
    scrubbing = true;
    cancelPlayback();
    stopWork();
    $('buffer').hidden = true;
  }
  const seconds = Number($('seek').value);
  $('seek').style.setProperty('--pct', seconds * 100 / clip.duration + '%');
  $('current').textContent = clock(seconds, true);
  video.currentTime = Math.min(seconds, clip.duration);
  moveCursor(seconds);
  renderBoxes();
  showDetection(null);
};
function commitSeek() {
  if (!scrubbing || !clip?.log) return;
  scrubbing = false;
  jump(Number($('seek').value), resumeAfterSeek);
}
$('seek').onchange = $('seek').onblur = $('seek').onpointercancel = commitSeek;

for (const el of document.querySelectorAll('[data-view]')) {
  el.addEventListener('click',()=>changeView(el.dataset.view));
}
$('diffNext').onclick = jumpToDifference;
$('split').onclick = event => {if (event.target.tagName === 'CANVAS') togglePlayback();};

video.addEventListener('seeked', () => {
  renderedIndex = -1;
  update();
});
video.addEventListener('timeupdate', update);
video.addEventListener('ended', () => {
  if (!clip?.log || scrubbing || video.seeking || !video.ended) return;
  clip.ended = true;
  setPlayState(false);
  update();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && clip?.playing) pause();
});
document.addEventListener('keydown', event => {
  if (!clip?.log || event.ctrlKey || event.metaKey || event.altKey ||
      event.target.closest('select,input,button,textarea,[contenteditable]')) return;
  if (event.code === 'Space') togglePlayback();
  else if (event.code === 'ArrowLeft') step(-1);
  else if (event.code === 'ArrowRight') step(1);
  else return;
  event.preventDefault();
});
const observer = new ResizeObserver(() => {renderBoxes();drawHistory();});
observer.observe($('stage'));
observer.observe($('timeline'));
window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  stopWork();
  generation++;
  closeDetectors();
  if (clip) URL.revokeObjectURL(clip.url);
});
updatePanels();
refreshLog();
settingsChanged();
initialize();

/* CPU inference runs off the UI thread. All assets are same-origin and version pinned. */
import * as ort from './vendor/ort.wasm.min.mjs';

ort.env.wasm.numThreads = 1; // GitHub Pages does not provide COOP/COEP for shared-memory threading.
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = new URL('./vendor/', import.meta.url).href;
ort.env.logLevel = 'error';
let session;
let queue = Promise.resolve();

async function initialize({bytes, info, wasmBytes}) {
  if (wasmBytes) ort.env.wasm.wasmBinary = wasmBytes;
  session = await ort.InferenceSession.create(bytes, {executionProviders:['wasm'], graphOptimizationLevel:'all'});
  if (session.inputNames[0] !== info.input.name || session.outputNames[0] !== info.output.name) throw new Error('모델 입출력 이름이 예상과 다릅니다.');
  const warmup = new ort.Tensor('float32', new Float32Array(3*640*640), [1,3,640,640]);
  const outputs = await session.run({[session.inputNames[0]]:warmup});
  const shape = outputs[session.outputNames[0]].dims;
  if (shape.join(',') !== '1,6,8400') throw new Error(`지원하지 않는 모델 출력 형태: ${shape}`);
  warmup.dispose(); Object.values(outputs).forEach(t=>t.dispose());
  self.postMessage({type:'ready', info, provider:'wasm',protocol:'compare-v1-v3'});
}

async function infer({id, passIndex, input}) {
  if (!session) throw new Error('모델이 아직 준비되지 않았습니다.');
  const tensor = new ort.Tensor('float32', input, [1,3,640,640]);
  const started = performance.now();
  let outputs;
  try {
    outputs = await session.run({[session.inputNames[0]]:tensor});
    const elapsed = performance.now() - started;
    const output = outputs[session.outputNames[0]];
    const data = new Float32Array(output.data);
    self.postMessage({type:'result', id, passIndex, data, dims:output.dims, inferenceMs:elapsed}, [data.buffer]);
  } finally {
    tensor.dispose(); if (outputs) Object.values(outputs).forEach(t=>t.dispose());
  }
}

self.onmessage = ({data}) => {
  queue = queue.then(()=>data.type === 'init' ? initialize(data) : infer(data))
    .catch(error=>self.postMessage({type:'error', id:data.id, passIndex:data.passIndex, phase:data.type, message:error.message || String(error)}));
};

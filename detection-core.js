/* Image coordinates in this module use [left, top, right, bottom] in original pixels
   unless a box is explicitly in the model's letterboxed input space. */
export const INPUT_SIZE = 640;
const SIZE = INPUT_SIZE;
const MAX_DETECTIONS = 300;
const MIN_UI_SCORE = .05;
const FLAME_CLASS_ID = 0;
const SMOKE_CLASS_ID = 1;
const MIN_TILE_SCORE = .45;
export const SMOKE_MATCH_IOU = .30;
export const MAX_SMOKE_REVIEWS = 3;

// Match Python round() for the resized dimensions, including exact .5 ties.
function roundEven(x) {const n = Math.floor(x); return x-n === .5 ? n+(n%2) : Math.round(x);}

export function preprocessRGBA(rgba, width, height) {
  const scale = Math.min(SIZE/width, SIZE/height);
  const resizedW = Math.max(1, roundEven(width*scale));
  const resizedH = Math.max(1, roundEven(height*scale));
  const left = Math.round((SIZE-resizedW)/2-.1);
  const top = Math.round((SIZE-resizedH)/2-.1);
  const plane = SIZE*SIZE;
  const input = new Float32Array(3*plane).fill(114/255);
  // Bilinear half-pixel resize, not a stretched square. Alpha is composited before this call.
  const x0 = new Int32Array(resizedW), x1 = new Int32Array(resizedW), wx = new Float32Array(resizedW);
  for (let x=0; x<resizedW; x++) {
    const sx = Math.max(0, Math.min(width-1, (x+.5)*width/resizedW-.5));
    x0[x] = Math.floor(sx); x1[x] = Math.min(width-1, x0[x]+1); wx[x] = sx-x0[x];
  }
  for (let y=0; y<resizedH; y++) {
    const sy = Math.max(0, Math.min(height-1, (y+.5)*height/resizedH-.5));
    const y0 = Math.floor(sy), y1 = Math.min(height-1,y0+1), wy = sy-y0;
    for (let x=0; x<resizedW; x++) {
      const a = (y0*width+x0[x])*4, b = (y0*width+x1[x])*4;
      const c = (y1*width+x0[x])*4, d = (y1*width+x1[x])*4;
      const dst = (y+top)*SIZE+x+left;
      for (let channel=0; channel<3; channel++) {
        const upper = rgba[a+channel]*(1-wx[x])+rgba[b+channel]*wx[x];
        const lower = rgba[c+channel]*(1-wx[x])+rgba[d+channel]*wx[x];
        input[channel*plane+dst] = Math.round(upper*(1-wy)+lower*wy)/255;
      }
    }
  }
  return {input, transform:{width,height,scale,left,top,resizedW,resizedH}};
}

export function intersectionOverUnion(a, b) {
  const w = Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]));
  const h = Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
  const intersection = w*h;
  const union = (a[2]-a[0])*(a[3]-a[1])+(b[2]-b[0])*(b[3]-b[1])-intersection;
  return union>0 ? intersection/union : 0;
}

// Save only candidates that can appear at the lowest UI threshold. Release each raw output
// before the next region runs, while keeping enough information to adjust both sliders.
export function readCandidates(data, dims, minimum=MIN_UI_SCORE) {
  if (dims.join(',') !== '1,6,8400' || data.length !== 50400) throw new Error('모델 출력 형태가 올바르지 않습니다.');
  const count = dims[2], candidates = [];
  for (let i=0; i<count; i++) {
    const flame = data[4*count+i], smoke = data[5*count+i];
    const classId = smoke>flame ? 1 : 0, score = Math.max(flame,smoke);
    if (!Number.isFinite(score) || score<minimum) continue;
    const cx=data[i], cy=data[count+i], w=data[2*count+i], h=data[3*count+i];
    if (![cx,cy,w,h].every(Number.isFinite) || w<=0 || h<=0) continue;
    candidates.push({classId,score,box:[cx-w/2,cy-h/2,cx+w/2,cy+h/2]});
  }
  return candidates.sort((a,b)=>b.score-a.score);
}

function decodeCandidates(candidates, transform, confidence, iou) {
  const kept=[];
  for (const candidate of candidates) {
    if (candidate.score<confidence) break;
    if (kept.some(k=>k.classId===candidate.classId && intersectionOverUnion(k.box,candidate.box)>iou)) continue;
    kept.push(candidate);
    if (kept.length===MAX_DETECTIONS) break;
  }
  const {width,height,scale,left,top} = transform;
  return kept.map(d=>({...d, box:[
    Math.max(0,Math.min(width,(d.box[0]-left)/scale)),
    Math.max(0,Math.min(height,(d.box[1]-top)/scale)),
    Math.max(0,Math.min(width,(d.box[2]-left)/scale)),
    Math.max(0,Math.min(height,(d.box[3]-top)/scale)),
  ]})).filter(d=>d.box[2]>d.box[0] && d.box[3]>d.box[1]);
}

export function decodeDetections(data, dims, transform, confidence=.25, iou=.5) {
  return decodeCandidates(readCandidates(data,dims,confidence), transform, confidence, iou);
}

function axisStarts(length, window, overlap) {
  if (length<=window) return [0];
  const count=Math.ceil((length-window)/(window*(1-overlap)))+1;
  return Array.from({length:count},(_,i)=>Math.round(i*(length-window)/(count-1)));
}

// Keep the original pixels: these are source-image crops, never crops of a 640px thumbnail.
export function buildPlan(width, height, {mode='tiled',tileSize=512,overlap=.2,maxTiles=12}={}) {
  if (![width,height].every(n=>Number.isInteger(n)&&n>0) || !['tiled','single'].includes(mode)
      || !Number.isInteger(tileSize) || tileSize<64 || !Number.isFinite(overlap) || overlap<0 || overlap>.5
      || !Number.isInteger(maxTiles) || maxTiles<1) {
    throw new Error('올바르지 않은 이미지 크기 또는 분할 설정입니다.');
  }
  const full={index:0,type:'full',x:0,y:0,width,height};
  let size=Math.ceil(tileSize), windows=[];
  if (mode==='tiled' && Math.max(width,height)>SIZE) {
    do {
      // Avoid two almost identical crops when a side is only slightly longer than a tile.
      const w=width<=size*1.15 ? width : size, h=height<=size*1.15 ? height : size;
      windows=[];
      if (w!==width || h!==height) {
        for (const y of axisStarts(height,h,overlap)) {
          for (const x of axisStarts(width,w,overlap)) windows.push({type:'tile',x,y,width:w,height:h});
        }
      }
      if (windows.length<=maxTiles) break;
      size+=32;
    } while (true);
  }
  return {mode,requestedSize:tileSize,actualSize:size,overlap,maxTiles,adjusted:size!==tileSize,
    tileCount:windows.length,passes:[full,...windows.map((r,i)=>({...r,index:i+1}))]};
}

function intersectionOverSmaller(a,b) {
  const intersection=Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*
    Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
  const area=Math.min((a[2]-a[0])*(a[3]-a[1]),(b[2]-b[0])*(b[3]-b[1]));
  return area>0 ? intersection/area : 0;
}

// A detector can leave a small margin even when an object continues beyond a crop.
function internalEdges(box, region, frame, margin) {
  return [
    region.x > 0 && box[0] <= margin,
    region.y > 0 && box[1] <= margin,
    region.x + region.width < frame.width && box[2] >= region.width - margin,
    region.y + region.height < frame.height && box[3] >= region.height - margin,
  ];
}

function sameObject(a, b, iou) {
  if (a.classId !== b.classId || a.passIndex === b.passIndex) return false;
  if (intersectionOverUnion(a.box, b.box) > iou) return true;
  // A crop may cut a large object at an internal seam. Use containment only when
  // the smaller box actually touches such a seam, so a nested object is not always removed.
  const area = d => (d.box[2] - d.box[0]) * (d.box[3] - d.box[1]);
  const smaller = area(a) < area(b) ? a : b;
  return smaller.cutEdges.some(Boolean) && intersectionOverSmaller(a.box, b.box) >= .85;
}

export function combineOutputs(outputs, confidence=.25, iou=.5) {
  if (!outputs.length) return [];
  const frame = outputs[0].region;
  const candidates = [];
  for (const {region, transform, candidates:local} of outputs) {
    for (const detection of decodeCandidates(local, transform, confidence, iou)) {
      const [x1, y1, x2, y2] = detection.box;
      candidates.push({
        classId:detection.classId, score:detection.score, passIndex:region.index,
        cutEdges:internalEdges(detection.box, region, frame, .01 * INPUT_SIZE / transform.scale),
        box:[x1 + region.x, y1 + region.y, x2 + region.x, y2 + region.y],
      });
    }
  }

  const groups = [];
  for (const candidate of candidates.sort((a,b) => b.score-a.score)) {
    const match = groups.find(group => sameObject(group.best, candidate, iou));
    if (match) {
      if (!match.sources.includes(candidate.passIndex)) match.sources.push(candidate.passIndex);
      // Match against the fixed highest-score box. Only extend sides of that box
      // cut by its crop, using an actual detection in another view as evidence.
      match.best.cutEdges.forEach((cut, side) => {
        if (!cut) return;
        const outer = side < 2 ? Math.min : Math.max;
        match.box[side] = outer(match.box[side], candidate.box[side]);
      });
    } else if (groups.length < MAX_DETECTIONS) {
      groups.push({best:candidate, box:[...candidate.box], sources:[candidate.passIndex]});
    }
  }
  return groups.map(({best, box, sources}) => ({classId:best.classId, score:best.score, passIndex:best.passIndex, box, sources}));
}

export function tileThreshold(confidence) {
  return Math.max(confidence, MIN_TILE_SCORE);
}

export {tileThreshold as tileFlameThreshold};

function overlapsSmoke(a, b, iou) {
  // A crop can contain only a small part of a plume already visible in the full frame.
  return intersectionOverUnion(a, b) > iou || intersectionOverSmaller(a, b) >= .7;
}

function smokeContext(frame, tile, box) {
  let width = Math.min(frame.width, 2 * tile.width);
  let height = Math.min(frame.height, 2 * tile.height);
  // Near the input size a double-width crop would simply repeat the full frame.
  if (width === frame.width && height === frame.height) {
    width = Math.floor((frame.width + tile.width) / 2);
    height = Math.floor((frame.height + tile.height) / 2);
  }
  const x = Math.round((box[0] + box[2] - width) / 2);
  const y = Math.round((box[1] + box[3] - height) / 2);
  return {
    x: Math.max(0, Math.min(x, frame.width - width)),
    y: Math.max(0, Math.min(y, frame.height - height)),
    width, height,
  };
}

// Plan once at the default thresholds. The UI can then filter all cached
// outputs, including wider views, without running a second scan on slider input.
export function planSmokeReviews(outputs) {
  if (outputs.length < 2) return [];
  const frame = outputs[0].region;
  const tile = outputs[1].region;
  const fullSmoke = combineOutputs([outputs[0]]).filter(d => d.classId === SMOKE_CLASS_ID);
  const reviews = [];
  for (const target of combineOutputs(outputs, MIN_TILE_SCORE)) {
    if (target.classId !== SMOKE_CLASS_ID || target.sources.includes(0)) continue;
    if (fullSmoke.some(d => overlapsSmoke(d.box, target.box, .5))) continue;
    const crop = smokeContext(frame, tile, target.box);
    const existing = reviews.find(r => r.x === crop.x && r.y === crop.y);
    if (existing) {
      existing.targets.push(target);
    } else if (reviews.length < MAX_SMOKE_REVIEWS) {
      reviews.push({type:'smoke-review', index:outputs.length + reviews.length, ...crop, targets:[target]});
    }
  }
  return reviews;
}

// Only a smoke detection in the wider view that matches a tile candidate is
// eligible. Keep the context box and its score, and retain the tile evidence.
function confirmedSmoke(reviews, confidence, iou) {
  const confirmed = [];
  for (const output of reviews) {
    const boxes = combineOutputs([output], confidence, iou).filter(d => d.classId === SMOKE_CLASS_ID);
    for (const target of output.region.targets) {
      if (target.score < tileThreshold(confidence)) continue;
      const match = boxes.find(d => intersectionOverUnion(target.box, d.box) >= SMOKE_MATCH_IOU);
      if (!match) continue;
      confirmed.push({
        ...match, tileScore:target.score, tileBox:target.box,
        sources:[...target.sources, match.passIndex],
      });
    }
  }
  return confirmed.sort((a, b) => b.score - a.score);
}

// Review passes must never change a flame or a full-frame detection.
export function selectDetections(outputs, confidence = .25, iou = .5) {
  const full = combineOutputs(outputs.slice(0, 1), confidence, iou);
  if (outputs.length <= 1 || full.length === MAX_DETECTIONS) return full;

  const primary = outputs.filter(output => output.region.type !== 'smoke-review');
  const reviews = outputs.slice(primary.length);
  const flames = full.filter(box => box.classId === FLAME_CLASS_ID);
  const minimum = tileThreshold(confidence);
  const additional = combineOutputs(primary, confidence, iou).filter(candidate => {
    if (candidate.classId !== FLAME_CLASS_ID || candidate.score < minimum) return false;
    if (candidate.sources.includes(0)) return false;
    return !flames.some(flame => intersectionOverUnion(flame.box, candidate.box) > iou);
  });

  const result = full.concat(additional.slice(0, MAX_DETECTIONS - full.length));
  for (const smoke of confirmedSmoke(reviews, confidence, iou)) {
    if (result.length === MAX_DETECTIONS) break;
    const duplicate = result.some(d => d.classId === SMOKE_CLASS_ID && overlapsSmoke(d.box, smoke.box, iou));
    if (!duplicate) result.push(smoke);
  }
  return result.sort((a, b) => b.score - a.score);
}


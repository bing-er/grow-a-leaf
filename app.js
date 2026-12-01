'use strict';

const canvas = document.querySelector('#leaf');
const context = canvas.getContext('2d');
const stage = document.querySelector('#stage');
const statusTitle = document.querySelector('#status-title');
const statusDetail = document.querySelector('#status-detail');
const stageState = document.querySelector('#stage-state');
const stageShape = document.querySelector('#stage-shape');
const exampleButton = document.querySelector('#example');
const clearButton = document.querySelector('#clear');
const replayButton = document.querySelector('#replay');
const shapeButtons = [...document.querySelectorAll('[data-shape]')];
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

const BOARD = { width: 700, height: 575 };
const BASE = { x: 343, y: 507 };
const TIP = { x: 363, y: 65 };
const BLADE_HEIGHT = BASE.y - TIP.y;
const SHAPES = {
  oval: { label: 'Oval leaf', width: 154, taper: .82, baseBias: .12 },
  lance: { label: 'Lance-shaped leaf', width: 103, taper: 1.2, baseBias: .08 },
  heart: { label: 'Heart-shaped leaf', width: 172, taper: .74, baseBias: .50 },
};
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const mix = (a, b, t) => a + (b - a) * t;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const lerpPoint = (a, b, t) => ({ x: mix(a.x, b.x, t), y: mix(a.y, b.y, t) });

let shape = 'oval';
let blade = makeBlade(shape);
let view;
let stroke = null;
let pointerId = null;
let network = null;
let animation = null;
let elapsed = 0;
let playbackStart = 0;

function randomSeed(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function edgeAt(kind, fraction, side) {
  const t = clamp(fraction, 0, 1);
  const spec = SHAPES[kind];
  const center = mix(BASE.x, TIP.x, t) + Math.sin(t * Math.PI) * 20;
  const envelope = Math.pow(Math.max(0, Math.sin(Math.PI * t)), spec.taper);
  const lowerWidth = 1 + spec.baseBias * (.55 - t) * 2;
  const serration = Math.pow(envelope, .75) * (1.15 * Math.sin(t * 154) + .85 * Math.sin(t * 71 + side));
  const width = (envelope * spec.width * lowerWidth + serration) * (side < 0 ? .94 : 1.04);
  const basalLobe = kind === 'heart' ? 62 * Math.sin(Math.PI * clamp(t / .24, 0, 1)) : 0;
  return { x: center + side * width, y: mix(BASE.y, TIP.y, t) + basalLobe };
}

function makeBlade(kind) {
  const rim = [];
  for (let i = 0; i <= 110; i++) rim.push(edgeAt(kind, i / 110, -1));
  for (let i = 109; i >= 0; i--) rim.push(edgeAt(kind, i / 110, 1));
  const path = new Path2D();
  path.moveTo(rim[0].x, rim[0].y);
  rim.slice(1).forEach(p => path.lineTo(p.x, p.y));
  path.closePath();
  return { rim, path, texture: makeBladeTexture(path) };
}

function makeBladeTexture(path) {
  const layer = document.createElement('canvas');
  layer.width = BOARD.width;
  layer.height = BOARD.height;
  const ctx = layer.getContext('2d');
  const coating = ctx.createLinearGradient(200, 200, 510, 390);
  coating.addColorStop(0, '#3b6b49');
  coating.addColorStop(.48, '#608754');
  coating.addColorStop(.65, '#3f6945');
  coating.addColorStop(1, '#254f3d');
  ctx.clip(path);
  ctx.fillStyle = coating;
  ctx.fillRect(0, 0, BOARD.width, BOARD.height);

  const luminescence = ctx.createRadialGradient(350, 212, 20, 350, 257, 244);
  luminescence.addColorStop(0, '#d1e3a661');
  luminescence.addColorStop(.62, '#b3cb7b12');
  luminescence.addColorStop(1, '#0b2c241f');
  ctx.fillStyle = luminescence;
  ctx.fillRect(0, 0, BOARD.width, BOARD.height);

  const rand = randomSeed(78193);
  for (let i = 0; i < 11400; i++) {
    const x = 155 + rand() * 408;
    const y = 62 + rand() * 483;
    const radius = .30 + rand() * 1.45;
    ctx.fillStyle = i % 3 ? '#d7eabb17' : '#142f2931';
    ctx.fillRect(x, y, radius, radius * .65);
  }
  return layer;
}

// Intersect a horizontal scan line with the outline. This also handles the
// notch and split lobes at the foot of the heart-shaped leaf.
function limitsAt(y) {
  let left = Infinity;
  let right = -Infinity;
  for (let i = 1; i < blade.rim.length; i++) {
    const a = blade.rim[i - 1];
    const b = blade.rim[i];
    if ((a.y <= y && y < b.y) || (b.y <= y && y < a.y)) {
      const x = mix(a.x, b.x, (y - a.y) / (b.y - a.y));
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
  }
  return { left, right };
}

function constrain(point) {
  const y = clamp(point.y, TIP.y + 1, BASE.y - 1);
  const { left, right } = limitsAt(y);
  const margin = Math.min(2, (right - left) / 2);
  return { x: clamp(point.x, left + margin, right - margin), y };
}

function measure(points) {
  const distances = [0];
  for (let i = 1; i < points.length; i++) distances.push(distances[i - 1] + distance(points[i - 1], points[i]));
  return { points, distances, length: distances.at(-1) };
}

function along(curve, fraction) {
  const target = clamp(fraction, 0, 1) * curve.length;
  for (let i = 1; i < curve.points.length; i++) {
    if (curve.distances[i] >= target) {
      const span = curve.distances[i] - curve.distances[i - 1];
      return lerpPoint(curve.points[i - 1], curve.points[i], span ? (target - curve.distances[i - 1]) / span : 0);
    }
  }
  return curve.points.at(-1);
}

function smoothStroke(points) {
  const raw = measure(points);
  // Resampling first keeps the branching independent of pointer event frequency.
  const divisions = Math.max(6, Math.ceil(raw.length / 8));
  const spaced = Array.from({ length: divisions + 1 }, (_, i) => along(raw, i / divisions));
  const result = [spaced[0]];
  for (let i = 1; i < spaced.length; i++) {
    result.push(lerpPoint(spaced[i - 1], spaced[i], .24), lerpPoint(spaced[i - 1], spaced[i], .76));
  }
  result.push(spaced.at(-1));
  return measure(result.map(constrain));
}

function cubic(a, b, c, d, steps) {
  const points = Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    const rest = 1 - t;
    const weight = [rest ** 3, 3 * rest ** 2 * t, 3 * rest * t ** 2, t ** 3];
    return {
      x: a.x * weight[0] + b.x * weight[1] + c.x * weight[2] + d.x * weight[3],
      y: a.y * weight[0] + b.y * weight[1] + c.y * weight[2] + d.y * weight[3],
    };
  });
  return measure(points);
}

function makeNetwork(rib) {
  const signature = [0, .25, .5, .75, 1].reduce((sum, fraction) => {
    const p = along(rib, fraction);
    return Math.imul(sum, 31) + Math.round(p.x * 17 + 11 * p.y);
  }, 8129);
  const rand = randomSeed(signature);
  const veins = [];
  const pairs = clamp(Math.round(rib.length / 48), 3, 10);
  for (let i = 0; i < pairs; i++) {
    for (const side of [-1, 1]) {
      const at = clamp(.08 + .82 * i / (pairs - 1) + .04 * (rand() - .5), .04, .95);
      const root = along(rib, at);
      const fraction = clamp((BASE.y - root.y) / BLADE_HEIGHT, 0, 1);
      const target = edgeAt(shape, Math.min(.982, fraction + .115 + rand() * .105), side);
      if ((target.x - root.x) * side < 13) continue;
      const end = lerpPoint(root, target, .962);
      const dx = end.x - root.x;
      const dy = end.y - root.y;
      const curve = cubic(root, { x: root.x + dx * .21, y: root.y + dy * .26 },
        { x: root.x + dx * .81, y: root.y + dy * .57 + 9 }, end, 26);
      const start = 210 + 2040 * at + 85 * rand();
      const duration = 600 + 2.6 * curve.length;
      veins.push({ curve, start, duration, tier: 1 });
      if (curve.length < 37) continue;

      for (const [atBranch, direction] of [[.31, -1], [.49, 1], [.64, -1], [.79, 1]]) {
        const origin = along(curve, atBranch);
        const reach = clamp(curve.length * (1 - atBranch) * (.45 + .1 * rand()), 11, 38);
        const goal = constrain({ x: origin.x + side * reach * (.44 + .38 * rand()), y: origin.y + direction * reach * (.75 + .27 * rand()) });
        if (distance(origin, goal) < 8) continue;
        const branch = cubic(origin, lerpPoint(origin, goal, .34),
          { x: goal.x - side * reach * .22, y: goal.y - direction * reach * .48 }, goal, 14);
        const childStart = start + duration * atBranch + 110;
        const childDuration = 320 + 4.9 * branch.length;
        veins.push({ curve: branch, start: childStart, duration: childDuration, tier: 2 });
        if (branch.length < 14) continue;

        const fork = along(branch, .59);
        const forkTip = constrain({ x: fork.x + side * (5 + 7 * rand()), y: fork.y - 4 - rand() * 10 });
        if (distance(fork, forkTip) < 5) continue;
        const twig = cubic(fork, { x: fork.x + side * 2, y: fork.y - 1 },
          { x: forkTip.x - side * 2, y: forkTip.y + 3 }, forkTip, 8);
        veins.push({ curve: twig, start: childStart + childDuration * .59 + 95, duration: 310, tier: 3 });
      }
    }
  }
  const end = veins.reduce((max, vein) => Math.max(max, vein.start + vein.duration), 850) + 160;
  return { rib, veins, end };
}

function setStatus(state, detail) {
  const messages = {
    ready: ['Ready to draw', 'Start at the lower dot and draw toward the upper dot.'],
    drawing: ['Drawing the midrib', 'Lift your pointer to let the side veins grow.'],
    growing: ['Veins are growing', 'Watch the larger veins branch first, followed by finer ones.'],
    done: ['Leaf grown', 'Replay this growth or draw another midrib to grow a different network.'],
  };
  const [title, hint] = messages[state];
  stage.dataset.state = state;
  stageState.textContent = title;
  statusTitle.textContent = title;
  statusDetail.textContent = detail || hint;
  clearButton.disabled = state === 'ready' && !network;
  replayButton.disabled = state !== 'done';
}

function resize() {
  const rect = canvas.getBoundingClientRect();
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const scale = Math.min(rect.width / BOARD.width, rect.height / BOARD.height);
  const left = (rect.width - BOARD.width * scale) / 2;
  const top = (rect.height - BOARD.height * scale) / 2;
  if (!scale) return;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  view = { width: rect.width, height: rect.height, scale, left, top, ratio };
  render();
}

function strokeCurve(curve, fraction) {
  const target = fraction * curve.length;
  context.beginPath();
  context.moveTo(curve.points[0].x, curve.points[0].y);
  for (let i = 1; i < curve.points.length; i++) {
    if (curve.distances[i] > target) {
      const span = curve.distances[i] - curve.distances[i - 1];
      const p = lerpPoint(curve.points[i - 1], curve.points[i], (target - curve.distances[i - 1]) / span);
      context.lineTo(p.x, p.y);
      break;
    }
    context.lineTo(curve.points[i].x, curve.points[i].y);
  }
  context.stroke();
}

function drawGuide() {
  context.strokeStyle = '#b0cf9a59';
  context.lineWidth = 1.15;
  context.setLineDash([3, 7]);
  context.beginPath();
  context.moveTo(BASE.x, BASE.y - 8);
  context.bezierCurveTo(BASE.x - 3, 369, 386, 226, TIP.x, TIP.y + 8);
  context.stroke();
  context.setLineDash([]);

  for (const [point, colour] of [[BASE, '#e0cf95'], [TIP, '#c3daae']]) {
    context.strokeStyle = colour;
    context.lineWidth = 1;
    context.beginPath();
    context.arc(point.x, point.y, 6.2, 0, Math.PI * 2);
    context.stroke();
    context.fillStyle = colour;
    context.beginPath();
    context.arc(point.x, point.y, 2, 0, Math.PI * 2);
    context.fill();
  }
}

function render() {
  if (!view) return;
  const { width, height, scale, left, top, ratio } = view;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  const field = context.createRadialGradient(width * .49, height * .44, 0,
    width * .52, height * .51, Math.max(width, height) * .66);
  field.addColorStop(0, '#264539');
  field.addColorStop(1, '#12251e');
  context.fillStyle = field;
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#b7d0b327';
  for (let x = 20; x < width; x += 24) {
    for (let y = 20; y < height; y += 24) context.fillRect(x, y, 1, 1);
  }

  context.save();
  context.translate(left, top);
  context.scale(scale, scale);
  context.lineCap = 'round';
  context.lineJoin = 'round';

  const maturity = stroke ? .16 : network ? .16 + .84 * Math.pow(clamp(elapsed / network.end, 0, 1), .73) : 0;
  context.fillStyle = '#2b4c3f';
  context.fill(blade.path);
  context.globalAlpha = .33 + .67 * maturity;
  context.drawImage(blade.texture, 0, 0);
  context.globalAlpha = 1;

  context.strokeStyle = '#9fb88ac4';
  context.lineWidth = 1.28;
  context.stroke(blade.path);
  context.strokeStyle = '#91a875cc';
  context.lineWidth = 1.85;
  context.beginPath();
  context.moveTo(BASE.x - 12, BASE.y + 37);
  context.quadraticCurveTo(BASE.x - 2, BASE.y + 21, BASE.x, BASE.y);
  context.stroke();

  if (stroke) {
    context.strokeStyle = '#f9eab6';
    context.lineWidth = 3;
    strokeCurve(measure(stroke), 1);
  } else if (network) {
    const colours = [null, '#def0a7e6', '#bbd688a6', '#9cc88880'];
    const widths = [0, 1.72, .98, .60];
    context.save();
    context.clip(blade.path);
    network.veins.forEach(vein => {
      if (elapsed <= vein.start) return;
      const grown = Math.min(1, (elapsed - vein.start) / vein.duration);
      const eased = grown * (2 - grown);
      context.strokeStyle = colours[vein.tier];
      context.lineWidth = widths[vein.tier];
      strokeCurve(vein.curve, eased);
      if (grown < 1 && vein.tier === 1) {
        const tip = along(vein.curve, eased);
        context.beginPath();
        context.fillStyle = '#f0f9c6';
        context.arc(tip.x, tip.y, 2, 0, Math.PI * 2);
        context.fill();
      }
    });
    context.strokeStyle = '#eff3bc';
    context.lineWidth = 3;
    strokeCurve(network.rib, 1);
    context.restore();
  } else {
    drawGuide();
  }
  context.restore();
}

function stopClock() {
  if (animation !== null) cancelAnimationFrame(animation);
  animation = null;
}

function tick(now) {
  elapsed = Math.min(network.end, now - playbackStart);
  render();
  if (elapsed < network.end) animation = requestAnimationFrame(tick);
  else {
    animation = null;
    setStatus('done');
  }
}

function play(from = 0) {
  stopClock();
  if (reduceMotion.matches) {
    elapsed = network.end;
    setStatus('done');
    render();
    return;
  }
  elapsed = from;
  playbackStart = performance.now() - elapsed;
  setStatus('growing');
  render();
  animation = requestAnimationFrame(tick);
}

function setupGrowth(points) {
  // Reading the stroke from base to tip makes reverse-direction input work too.
  const ordered = points[0].y < points.at(-1).y ? [...points].reverse() : points;
  network = makeNetwork(smoothStroke(ordered));
  play();
}

function fromEvent(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left - view.left) / view.scale, y: (event.clientY - rect.top - view.top) / view.scale };
}

function beginStroke(event) {
  if (!view || pointerId !== null || event.button !== 0) return;
  const point = fromEvent(event);
  const { left, right } = limitsAt(point.y);
  const nearGuide = distance(BASE, point) < 22 || distance(TIP, point) < 22;
  if (!nearGuide && (point.x < left || point.x > right || point.y > BASE.y)) {
    if (!network) setStatus('ready', 'Start inside the outline or at the lower dot.');
    return;
  }
  stopClock();
  pointerId = event.pointerId;
  canvas.setPointerCapture(pointerId);
  stroke = [constrain(point)];
  setStatus('drawing');
  render();
}

function extendStroke(event) {
  if (event.pointerId !== pointerId || !stroke) return;
  const point = constrain(fromEvent(event));
  if (distance(stroke.at(-1), point) < 2.5 || stroke.length >= 1000) return;
  stroke.push(point);
  render();
}

function restoreSketch(detail) {
  if (!network) setStatus('ready', detail);
  else if (elapsed < network.end) play(elapsed);
  else setStatus('done', detail);
  render();
}

function finishStroke(event) {
  if (event.pointerId !== pointerId || !stroke) return;
  extendStroke(event);
  const drawn = stroke;
  stroke = null;
  pointerId = null;
  if (drawn.length < 2 || Math.abs(drawn[0].y - drawn.at(-1).y) < BLADE_HEIGHT * .16) {
    restoreSketch('Try a longer stroke from the base toward the tip.');
    return;
  }
  setupGrowth(drawn);
}

function cancelStroke(event) {
  if (event.pointerId !== pointerId) return;
  pointerId = null;
  stroke = null;
  restoreSketch();
}

function reset() {
  stopClock();
  if (pointerId !== null && canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
  pointerId = null;
  stroke = null;
  network = null;
  elapsed = 0;
  setStatus('ready');
  render();
}

function changeShape(button) {
  if (button.dataset.shape === shape) return;
  shape = button.dataset.shape;
  blade = makeBlade(shape);
  shapeButtons.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  stageShape.textContent = SHAPES[shape].label;
  reset();
}

function example() {
  reset();
  const points = Array.from({ length: 56 }, (_, i) => {
    const t = i / 55;
    return constrain({ x: mix(BASE.x, TIP.x, t) + 23 * Math.sin(Math.PI * t * 1.92) * Math.sin(Math.PI * t), y: mix(BASE.y, TIP.y, t) });
  });
  setupGrowth(points);
}

if (context) {
  canvas.addEventListener('pointerdown', beginStroke);
  canvas.addEventListener('pointermove', extendStroke);
  canvas.addEventListener('pointerup', finishStroke);
  canvas.addEventListener('pointercancel', cancelStroke);
  canvas.addEventListener('lostpointercapture', cancelStroke);
  exampleButton.addEventListener('click', example);
  clearButton.addEventListener('click', reset);
  replayButton.addEventListener('click', () => play());
  shapeButtons.forEach(button => button.addEventListener('click', () => changeShape(button)));
  reduceMotion.addEventListener('change', event => {
    if (event.matches && animation !== null) play(elapsed);
  });
  new ResizeObserver(resize).observe(stage);
  setStatus('ready');
  resize();
} else {
  setStatus('ready', 'A canvas-enabled browser is needed to draw.');
  shapeButtons.forEach(button => { button.disabled = true; });
  exampleButton.disabled = true;
}

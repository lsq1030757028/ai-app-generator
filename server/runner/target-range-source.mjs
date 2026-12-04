import { entrypoint } from './contracts.mjs';

export function compileTargetRange() {
  return {
    [entrypoint]: `
import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './range.css';

const width = 800;
const height = 480;
const focal = 405;
const eye = 1.55;
const targets = [
  { x: 0, y: eye, z: 10 }, { x: -2.6, y: 2.05, z: 13 },
  { x: 2.5, y: 1.3, z: 16 }, { x: -2.1, y: 1.45, z: 20 },
];
const directions = { w: [0, 1], a: [-1, 0], s: [0, -1], d: [1, 0] };
const initial = () => ({ x: 0, z: 2, yaw: 0, pitch: 0, shots: 0, hits: 0, active: 0, feedback: '等待开火' });
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function draw(ctx: CanvasRenderingContext2D, view: ReturnType<typeof initial>) {
  const sin = Math.sin(view.yaw);
  const cos = Math.cos(view.yaw);
  const horizon = height / 2 + view.pitch * focal;
  const background = ctx.createLinearGradient(0, 0, 0, height);
  background.addColorStop(0, '#192e45');
  background.addColorStop(1, '#353247');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  function camera(x: number, y: number, z: number) {
    const dx = x - view.x, dz = z - view.z;
    return { u: dx * cos - dz * sin, v: y - eye, depth: dx * sin + dz * cos };
  }
  const screen = ({ u, v, depth }: ReturnType<typeof camera>) => ({
    x: width / 2 + focal * u / depth, y: horizon - focal * v / depth,
  });
  function line(a: [number, number, number], b: [number, number, number], color: string, thickness = 1) {
    let start = camera(...a), end = camera(...b);
    const near = 0.12;
    if (start.depth < near && end.depth < near) return;
    const clip = (from: typeof start, to: typeof start) => {
      const fraction = (near - from.depth) / (to.depth - from.depth);
      return { u: from.u + (to.u - from.u) * fraction, v: from.v + (to.v - from.v) * fraction, depth: near };
    };
    if (start.depth < near) start = clip(start, end);
    if (end.depth < near) end = clip(end, start);
    const first = screen(start), last = screen(end);
    ctx.strokeStyle = color;
    ctx.lineWidth = thickness;
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
  }
  for (let z = 2; z <= 22; z += 2) {
    line([-4, 0, z], [4, 0, z], '#4d6a7c');
    line([-4, 0, z], [-4, 3.8, z], '#42617a');
    line([4, 0, z], [4, 3.8, z], '#42617a');
    line([-4, 3.8, z], [4, 3.8, z], '#315269');
  }
  for (let x = -4; x <= 4; x += 2) line([x, 0, 0], [x, 0, 22], '#507084');
  for (const x of [-4, 4]) {
    line([x, 1, 0], [x, 1, 22], '#5c9b9c', 2);
    line([x, 3.8, 0], [x, 3.8, 22], '#63829b', 2);
  }
  const target = targets[view.active % targets.length];
  const position = camera(target.x, target.y, target.z);
  if (position.depth < 0.12) return;
  const center = screen(position);
  const radius = focal * 0.47 / position.depth;
  const rings = ['#f5d4a4', '#e58369', '#462e48', '#fbdda3'];
  rings.forEach((color, index) => {
    ctx.beginPath();
    ctx.fillStyle = color;
    ctx.arc(center.x, center.y, radius * (1 - index * 0.22), 0, Math.PI * 2);
    ctx.fill();
  });
}

function Range() {
  const [view, setView] = useState(initial);
  const [flash, setFlash] = useState(false);
  const stage = useRef<HTMLCanvasElement>(null);
  const timer = useRef(0);
  useLayoutEffect(() => {
    const ctx = stage.current?.getContext('2d');
    if (ctx) draw(ctx, view);
  }, [view]);
  useLayoutEffect(() => () => window.clearTimeout(timer.current), []);

  function aim(event: React.PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const yaw = (2 * (event.clientX - rect.left) / rect.width - 1) * 0.72;
    const pitch = (1 - 2 * (event.clientY - rect.top) / rect.height) * 0.40;
    setView((current) => ({ ...current, yaw, pitch }));
  }
  function move(event: React.KeyboardEvent<HTMLCanvasElement>) {
    const direction = directions[event.key.toLowerCase()];
    if (!direction) return;
    event.preventDefault();
    const [lateral, forward] = direction;
    setView((current) => {
      const sin = Math.sin(current.yaw), cos = Math.cos(current.yaw);
      return { ...current, x: clamp(current.x + lateral * cos + forward * sin, -3, 3),
        z: clamp(current.z + forward * cos - lateral * sin, 1, 7) };
    });
  }
  function shoot() {
    stage.current?.focus();
    setFlash(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFlash(false), 420);
    setView((current) => {
      const target = targets[current.active % targets.length];
      const dx = target.x - current.x, dz = target.z - current.z;
      const depth = dx * Math.sin(current.yaw) + dz * Math.cos(current.yaw);
      const horizontal = dx * Math.cos(current.yaw) - dz * Math.sin(current.yaw);
      const vertical = target.y - eye - current.pitch * depth;
      const hit = depth > 0.12 && Math.hypot(horizontal, vertical) <= 0.47;
      return { ...current, shots: current.shots + 1, hits: current.hits + Number(hit),
        active: current.active + Number(hit), feedback: hit ? '命中' : '未命中' };
    });
  }
  function restart() {
    window.clearTimeout(timer.current);
    setFlash(false);
    setView(initial());
    stage.current?.focus();
  }
  const accuracy = view.shots ? Math.round(100 * view.hits / view.shots) : 0;
  return <main>
    <header><h1>弧光靶场</h1><button type="button" data-testid="range-restart" onClick={restart}>重新开始</button></header>
    <p id="controls">移动鼠标调整视角，点击画面开火。点击画面聚焦后用 WASD 移动。</p>
    <div className="arena">
      <canvas ref={stage} width={width} height={height} tabIndex={0} data-testid="range-stage"
        aria-label="第一人称靶场" aria-describedby="controls" onPointerMove={aim} onKeyDown={move} onClick={shoot} />
      <span aria-hidden="true" className="reticle" data-testid="range-reticle">+</span>
      <div key={view.shots} aria-hidden="true" className="flash" data-testid="range-flash" hidden={!flash}></div>
      <span className="feedback" role="status" data-testid="range-feedback">{view.feedback}</span>
    </div>
    <dl aria-label="计分面板">
      <div><dt>得分</dt><dd data-testid="range-score">{view.hits * 100}</dd></div>
      <div><dt>射击数</dt><dd data-testid="range-shots">{view.shots}</dd></div>
      <div><dt>命中数</dt><dd data-testid="range-hits">{view.hits}</dd></div>
      <div><dt>命中率</dt><dd data-testid="range-accuracy">{accuracy}%</dd></div>
      <div><dt>位置</dt><dd data-testid="range-position">{+view.x.toFixed(1)}, {+view.z.toFixed(1)}</dd></div>
    </dl>
  </main>;
}

createRoot(document.getElementById('root')!).render(<Range />);
`,
    'src/range.css': `
:root { color-scheme: dark; font: 16px system-ui, sans-serif; background:#131e2c; color:#edf1f4; }
* { box-sizing:border-box; }
body { margin:0; }
main { max-width:880px; margin:auto; padding:20px clamp(12px, 4vw, 32px); }
header { display:flex; align-items:center; justify-content:space-between; gap:12px; }
h1 { margin:0; font-size:clamp(1.35rem, 4vw, 2rem); }
p, dt { color:#c2d4df; }
button { font:inherit; border:1px solid #7aa6aa; background:#223747; color:#fff; padding:8px 13px; border-radius:6px; cursor:pointer; }
.arena { position:relative; overflow:hidden; border:1px solid #5c788e; border-radius:8px; }
canvas { width:100%; height:auto; display:block; cursor:crosshair; }
canvas:focus-visible { outline:2px solid #f5d4a4; outline-offset:-3px; }
.reticle,.flash,.feedback { pointer-events:none; position:absolute; }
.reticle { top:50%; left:50%; transform:translate(-50%,-50%); color:#fff; font:700 26px/1 system-ui; text-shadow:0 0 4px #111; }
.flash { inset:auto 0 0; height:50%; background:radial-gradient(ellipse at bottom,#ffe0a3 0%,transparent 64%); animation:flare 420ms ease-out both; }
@keyframes flare { from { opacity:.8; } to { opacity:.03; } }
.feedback { bottom:12px; left:12px; border-radius:4px; padding:5px 9px; background:#182334; color:#fff; }
dl { display:grid; grid-template-columns:repeat(auto-fit,minmax(90px,1fr)); gap:8px; margin:12px 0 0; }
dl div { padding:8px 10px; background:#223347; border-radius:6px; }
dt { font-size:.83rem; }
dd { margin:0; font-size:1.2rem; font-variant-numeric:tabular-nums; }
`,
  };
}

import { entrypoint, platformGameTestIds as ids } from './contracts.mjs';
import { platformGameTitle } from './product-behavior.mjs';

export function compilePlatformGame(goal, coinPoints) {
  const settings = JSON.stringify({ goal, title: platformGameTitle(goal), coinPoints, ids }).replace(/</g, '\\u003c');
  return {
    [entrypoint]: `
import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import './platform.css';

const settings = ${settings};
const ids = settings.ids;
const trackWidth = 560;
const ground = 164;
const coin = { x: 116, y: 149, width: 16, height: 16 };
const hazard = { x: 246, y: 143, width: 20, height: 21 };
const goal = { x: 466, y: 108, width: 24, height: 56 };
const start = { x: 24, y: 136, width: 22, height: 28 };
type Box = typeof start;

function intersects(a: Box, b: Box) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function Trail() {
  const stage = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = stage.current!;
    const nodes = Object.fromEntries(Object.entries(ids).filter(([key]) => key !== 'stage')
      .map(([key, id]) => [key, root.querySelector<HTMLElement>('[data-testid="' + id + '"]')!]));
    const player = { ...start };
    const keys = new Set<string>();
    let velocity = 0, score = 0, frame = 0, previousTime = 0, accumulator = 0;
    let collected = false;
    let phase = 'playing';
    function draw() {
      root.dataset.state = phase;
      nodes.score.textContent = '金币分：' + score;
      nodes.status.textContent = phase === 'playing' ? '前往风铃塔' : phase === 'won' ? '已抵达风铃塔' : '撞到路障，可以重新开始';
      nodes.coin.hidden = collected;
      for (const [key, box] of Object.entries({ player, coin, hazard, goal })) {
        const style = nodes[key].style;
        style.left = (box.x / trackWidth * 100) + '%';
        style.top = box.y + 'px';
        style.width = (box.width / trackWidth * 100) + '%';
        style.height = box.height + 'px';
      }
    }
    function advance() {
      if (phase !== 'playing') return;
      const direction = Number(keys.has('ArrowRight')) - Number(keys.has('ArrowLeft'));
      player.x = Math.max(2, Math.min(trackWidth - player.width - 2, player.x + direction * 3.5));
      if (velocity || player.y !== start.y) {
        player.y = Math.min(start.y, player.y + velocity);
        velocity = player.y === start.y ? 0 : velocity + 0.45;
      }
      if (!collected && intersects(player, coin)) {
        score += settings.coinPoints;
        collected = true;
      }
      if (intersects(player, hazard)) phase = 'lost';
      else if (intersects(player, goal)) phase = 'won';
    }
    function animate(time: number) {
      if (previousTime) accumulator += Math.min(time - previousTime, 48);
      previousTime = time;
      while (accumulator >= 1000 / 60) {
        advance();
        accumulator -= 1000 / 60;
      }
      draw();
      frame = requestAnimationFrame(animate);
    }
    function keydown(event: KeyboardEvent) {
      if (event.code === 'Space' && event.target === nodes.restart) return;
      if (!['ArrowLeft', 'ArrowRight', 'Space'].includes(event.code)) return;
      event.preventDefault();
      keys.add(event.code);
      if (event.code === 'Space' && !event.repeat && player.y === start.y && phase === 'playing') velocity = -9.5;
    }
    function keyup(event: KeyboardEvent) { keys.delete(event.code); }
    function clearKeys() { keys.clear(); }
    function restart() {
      Object.assign(player, start);
      velocity = score = 0;
      collected = false;
      phase = 'playing';
      clearKeys();
      draw();
      root.focus();
    }
    root.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', clearKeys);
    nodes.restart.addEventListener('click', restart);
    draw();
    frame = requestAnimationFrame(animate);
    return () => {
      root.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', clearKeys);
      nodes.restart.removeEventListener('click', restart);
      cancelAnimationFrame(frame);
    };
  }, []);
  return <main className="trail">
    <h1>{settings.title}</h1>
    <p id="instructions">聚焦场景后用左右方向键移动，按空格跳跃，越过路障并抵达风铃塔。</p>
    <section className="terrain" ref={stage} data-testid={ids.stage} tabIndex={0}
      aria-label="风铃峡谷游戏场景" aria-describedby="instructions">
      <div className="hud"><span data-testid={ids.score} /><span data-testid={ids.status} aria-live="polite" />
        <button type="button" data-testid={ids.restart}>重新开始</button></div>
      <div className="ground" aria-hidden="true" style={{ top: ground }} />
      <span className="sprite courier" data-testid={ids.player} role="img" aria-label="风铃信使" />
      <span className="sprite spark" data-testid={ids.coin} role="img" aria-label="金币" />
      <span className="sprite thorns" data-testid={ids.hazard} role="img" aria-label="路障" />
      <span className="sprite tower" data-testid={ids.goal} role="img" aria-label="风铃塔" />
    </section>
  </main>;
}

createRoot(document.getElementById('root')!).render(<Trail />);
`,
    'src/platform.css': `
* { box-sizing: border-box; }
body { margin: 0; background: #0b2530; color: #edf7e7; font-family: system-ui, sans-serif; }
.trail { max-width: 588px; margin: auto; padding: 14px; }
.trail h1 { margin: 0; font-size: 28px; }
.trail p { margin: 6px 0; font-size: 14px; line-height: 1.4; }
.terrain { height: 198px; position: relative; overflow: hidden; border-radius: 11px; margin-top: 12px;
  background: linear-gradient(#103743, #286274); outline: 2px solid #3c6872; }
.terrain:focus-visible { outline: 3px solid #f9d377; outline-offset: 3px; }
.hud { position: relative; z-index: 1; padding: 7px 9px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center;
  background: #0c2a36; color: #f2f8e9; font-size: 13px; }
.hud button { margin-left: auto; color: #142e30; background: #f8d37d; border: 0; border-radius: 5px; padding: 4px 8px; cursor: pointer; }
.ground { position: absolute; inset-inline: 0; bottom: 0; background: #294a36; border-top: 3px solid #8bc484; }
.sprite { position: absolute; display: block; }
.sprite[hidden] { display: none; }
.courier { background: #f2f1be; border: 2px solid #446b71; border-radius: 6px 6px 2px 2px; }
.courier::after { content: ''; position: absolute; width: 45%; height: 34%; right: 13%; top: 19%; border-radius: 2px;
  background: #174952; }
.spark { border-radius: 50%; background: #ffc960; border: 2px solid #fff1b0; }
.thorns { background: #d86161; border: 2px solid #ffaf95; border-radius: 4px 4px 1px 1px; }
.tower { background: #79c9a1; border: 3px solid #d0f2c1; border-radius: 6px 6px 2px 2px; }
`,
  };
}

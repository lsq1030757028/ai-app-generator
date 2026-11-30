import { setTimeout as delay } from 'node:timers/promises';
import { platformGameTestIds } from './contracts.mjs';

const right = ({ x, width }) => x + width;
const bottom = ({ y, height }) => y + height;
const near = (left, right, tolerance = 4) => Math.abs(left - right) <= tolerance;

function requirePlay(condition, reason) {
  if (!condition) throw new Error(`Platform play: ${reason}`);
}

async function readScene(stage) {
  const scene = await stage.evaluate((root, ids) => {
    const rectangle = (element) => {
      if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return null;
      const { x, y, width, height } = element.getBoundingClientRect();
      if (width < 2 || height < 2) return null;
      return { x, y, width, height };
    };
    const hasColor = (value) => Boolean(value && value !== 'none' && value !== 'transparent' &&
      !/\/\s*0(?:\.0+)?%?\s*\)$/u.test(value) &&
      !/^(?:rgba|hsla)\([^)]*,\s*0(?:\.0+)?%?\s*\)$/u.test(value));
    const visibleBounds = (element, box) => {
      let left = Math.max(0, box.x);
      let top = Math.max(0, box.y);
      let right = Math.min(innerWidth, box.x + box.width);
      let bottom = Math.min(innerHeight, box.y + box.height);
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        if (/\bopacity\(0(?:\.0+)?%?\)/u.test(style.filter) || style.contentVisibility === 'hidden') return null;
        if (ancestor === element) continue;
        const bounds = ancestor.getBoundingClientRect();
        if (style.overflowX !== 'visible') {
          left = Math.max(left, bounds.x + ancestor.clientLeft);
          right = Math.min(right, bounds.x + ancestor.clientLeft + ancestor.clientWidth);
        }
        if (style.overflowY !== 'visible') {
          top = Math.max(top, bounds.y + ancestor.clientTop);
          bottom = Math.min(bottom, bounds.y + ancestor.clientTop + ancestor.clientHeight);
        }
      }
      return right - left >= 2 && bottom - top >= 2 ? { left, top, right, bottom } : null;
    };
    const hasBackgroundOrBorder = (style) => hasColor(style.backgroundColor) ||
      (/gradient\(/u.test(style.backgroundImage) &&
        (style.backgroundImage.match(/(?:rgba?|hsla?|color|lab|lch|oklab|oklch)\([^)]*\)/gu) ?? []).some(hasColor)) ||
      ['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(style[`border${side}Width`]) > 0 &&
        !['none', 'hidden'].includes(style[`border${side}Style`]) && hasColor(style[`border${side}Color`]));
    const hasPaint = (element, style) => {
      if (hasBackgroundOrBorder(style)) return true;
      if (element instanceof HTMLImageElement) return element.complete && element.naturalWidth > 0;
      if (element instanceof SVGGraphicsElement && element.matches('path,rect,circle,ellipse,polygon,polyline,line,text,use')) {
        return (hasColor(style.fill) && Number(style.fillOpacity) > 0) ||
          (hasColor(style.stroke) && Number(style.strokeOpacity) > 0 && parseFloat(style.strokeWidth) > 0);
      }
      if (hasColor(style.webkitTextFillColor || style.color)) {
        for (const node of element.childNodes) {
          if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          if ([...range.getClientRects()].some((bounds) => visibleBounds(element, bounds))) return true;
        }
      }
      return ['::before', '::after'].some((pseudo) => {
        const style = getComputedStyle(element, pseudo);
        return !['none', 'normal'].includes(style.content) && Number(style.opacity) > 0 &&
          style.visibility === 'visible' && hasBackgroundOrBorder(style);
      });
    };
    const isPainted = (owner) => {
      for (const element of [owner, ...owner.querySelectorAll('*')]) {
        const box = rectangle(element);
        const visible = box && visibleBounds(element, box);
        if (!visible || !hasPaint(element, getComputedStyle(element))) continue;
        for (const horizontal of [0.2, 0.5, 0.8]) {
          for (const vertical of [0.2, 0.5, 0.8]) {
            const x = visible.left + (visible.right - visible.left) * horizontal;
            const y = visible.top + (visible.bottom - visible.top) * vertical;
            const stack = document.elementsFromPoint(x, y);
            const actor = stack.findIndex((node) => node === element || element.contains(node));
            if (actor >= 0 && stack.slice(0, actor).every((cover) => owner.contains(cover) || cover.contains(owner) ||
                !cover.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
                !hasBackgroundOrBorder(getComputedStyle(cover)))) return true;
          }
        }
      }
      return false;
    };
    const positions = (node) => [...root.querySelectorAll(`[data-testid="${ids[node]}"]`)];
    const read = (node, optional = false) => {
      const elements = positions(node);
      if (elements.length !== 1 && !(optional && !elements.length)) throw new Error(`Expected exactly one ${ids[node]}`);
      return elements[0];
    };
    const area = rectangle(root);
    const pointerlessPaint = [];
    if (area) {
      for (const element of document.querySelectorAll('*')) {
        if (!(element instanceof HTMLElement || element instanceof SVGElement)) continue;
        const style = getComputedStyle(element);
        if (style.pointerEvents !== 'none') continue;
        const box = rectangle(element);
        if (!box || box.x >= area.x + area.width || box.y >= area.y + area.height ||
            box.x + box.width <= area.x || box.y + box.height <= area.y || !hasPaint(element, style)) continue;
        pointerlessPaint.push({
          element, value: element.style.getPropertyValue('pointer-events'),
          priority: element.style.getPropertyPriority('pointer-events'), hadStyle: element.hasAttribute('style'),
        });
      }
    }
    const readVisible = (node, optional, painted = false) => {
      const element = read(node, optional);
      const box = rectangle(element);
      if (!area || !box || box.x < Math.max(0, area.x) - 2 || box.y < Math.max(0, area.y) - 2 ||
          box.x + box.width > Math.min(innerWidth, area.x + area.width) + 2 ||
          box.y + box.height > Math.min(innerHeight, area.y + area.height) + 2 || !visibleBounds(element, box)) return null;
      if (painted && !isPainted(element)) throw new Error(`${ids[node]} needs visible painted content`);
      return box;
    };
    try {
      // Visual paint still covers a sprite when the covering element does not receive pointer input.
      // This synchronous observation sends no browser input before restoring every change.
      for (const { element } of pointerlessPaint) element.style.setProperty('pointer-events', 'auto', 'important');
      const score = readVisible('score') ? read('score').innerText?.trim() : '';
      const status = readVisible('status') ? read('status').innerText?.trim() : '';
      return { area, player: readVisible('player', false, true), coin: readVisible('coin', true, true), hazard: readVisible('hazard', false, true),
        goal: readVisible('goal', false, true), score, status, state: root.getAttribute('data-state') };
    } finally {
      for (const { element, value, priority, hadStyle } of pointerlessPaint) {
        if (value) element.style.setProperty('pointer-events', value, priority);
        else element.style.removeProperty('pointer-events');
        if (!hadStyle && !element.style.length) element.removeAttribute('style');
      }
    }
  }, platformGameTestIds);
  requirePlay(scene.area && scene.player && scene.hazard && scene.goal,
    'player, hazard and goal must stay visible inside the playable stage');
  const numbers = [...(scene.score ?? '').matchAll(/[-+]?\d+/gu)];
  requirePlay(numbers.length === 1 && Number.isSafeInteger(Number(numbers[0][0])) && Number(numbers[0][0]) >= 0 &&
    scene.status && ['playing', 'lost', 'won'].includes(scene.state), 'show a numeric score and visible play status');
  return { ...scene, score: Number(numbers[0][0]) };
}

function sweep(previous, current) {
  const x = Math.min(previous.x, current.x);
  const y = Math.min(previous.y, current.y);
  return { x, y, width: Math.max(right(previous), right(current)) - x, height: Math.max(bottom(previous), bottom(current)) - y };
}

function touches(player, object) {
  const gap = 3;
  return right(player) >= object.x - gap && player.x <= right(object) + gap &&
    bottom(player) >= object.y - gap && player.y <= bottom(object) + gap;
}

async function waitForPlay(stage, initial, timeout, description, accept) {
  const deadline = Date.now() + timeout;
  let previous = initial;
  let lastTime = Date.now();
  while (Date.now() < deadline) {
    await delay(18);
    const current = await readScene(stage);
    const now = Date.now();
    const reasonable = Math.max(20, (now - lastTime) * 1.4);
    requirePlay(Math.abs(current.player.x - previous.player.x) <= reasonable &&
      Math.abs(current.player.y - previous.player.y) <= reasonable,
    'keyboard input must move the visible player through the level, without teleporting');
    if (accept(current, previous)) return current;
    previous = current;
    lastTime = now;
  }
  throw new Error(`Platform play: ${description}`);
}

async function withKey(keyboard, key, action) {
  await keyboard.down(key);
  try {
    return await action();
  } finally {
    await keyboard.up(key);
  }
}

function sameStart(scene, original) {
  return scene.state === 'playing' && scene.score === 0 && scene.status === original.status &&
    ['player', 'coin', 'hazard', 'goal'].every((name) => scene[name] && near(scene[name].x, original[name].x) && near(scene[name].y, original[name].y));
}

function observePickup(start, expectedCoinPoints) {
  let score;
  let contacted = false;
  return (current, previous) => {
    const playerPath = sweep(previous.player, current.player);
    contacted ||= touches(playerPath, current.coin ?? previous.coin ?? start.coin);
    if (score !== undefined) {
      requirePlay(current.score === score && !current.coin, 'a single pickup must persist and score only once');
      return score;
    }
    requirePlay(contacted || (current.score === 0 && current.coin), 'score changed or a coin disappeared before any visible player contact');
    requirePlay(current.score === 0 || current.score === expectedCoinPoints,
      `coin contact must add exactly ${expectedCoinPoints} points, observed ${current.score}`);
    if (current.score > 0 && !current.coin) {
      requirePlay(contacted, 'the visible pickup must cause the score increase');
      score = current.score;
    }
    return score;
  };
}

export async function verifyPlatformPlay(stage, keyboard, expectedCoinPoints = 1) {
  await stage.waitFor({ state: 'visible' });
  await stage.focus();
  requirePlay(await stage.evaluate((root) => document.activeElement === root), 'the game stage must receive focus for keyboard play');
  const initial = await readScene(stage);
  requirePlay(initial.state === 'playing' && initial.score === 0 && initial.coin &&
    initial.coin.x - right(initial.player) >= 20 && initial.hazard.x - right(initial.coin) >= 12 &&
    initial.goal.x - right(initial.hazard) >= 30 &&
    touches({ ...initial.player, x: initial.coin.x }, initial.coin) &&
    touches({ ...initial.player, x: initial.hazard.x }, initial.hazard) &&
    touches({ ...initial.player, x: initial.goal.x }, initial.goal),
  'use an open starting runway, then a walkable coin, a ground hazard and a visible goal in order');

  const untriggered = (sample) => requirePlay(sample.state === 'playing' && sample.score === 0 && sample.coin,
    'starting movement or a jump in free space cannot score, end play, or collect the coin');
  const idle = async () => {
    await delay(120);
    const settled = await readScene(stage);
    await delay(140);
    const after = await readScene(stage);
    requirePlay(near(settled.player.x, after.player.x, 3), 'releasing a direction key must stop movement');
    untriggered(after);
    return after;
  };
  const move = (key, from, offset) => withKey(keyboard, key, () => waitForPlay(stage, from, 2400,
    `holding ${key} did not move the player`, (current) => {
    untriggered(current);
    return offset > 0 ? current.player.x - from.player.x >= offset : current.player.x - from.player.x <= offset;
  }));
  const moved = await move('ArrowRight', initial, 12);
  const still = await idle();
  const returned = await move('ArrowLeft', still, -9);
  const ground = await idle();
  const airborne = await withKey(keyboard, 'Space', () => waitForPlay(stage, ground, 2600,
    'the jump key did not lift the player', (current) => {
    untriggered(current);
    return ground.player.y - current.player.y >= 12;
  }));
  await waitForPlay(stage, airborne, 3800, 'the player did not land after the jump', (current) => {
    untriggered(current);
    return near(current.player.y, ground.player.y);
  });

  const lostPickup = observePickup(initial, expectedCoinPoints);
  const beforeLost = await readScene(stage);
  const lost = await withKey(keyboard, 'ArrowRight', () => waitForPlay(stage, beforeLost, 8000,
    'walking into the visible hazard did not end the run', (current, previous) => {
    const score = lostPickup(current, previous);
    const hitHazard = touches(sweep(previous.player, current.player), previous.hazard);
    if (current.state === 'playing') return false;
    requirePlay(current.state === 'lost' && current.status !== initial.status && score !== undefined && hitHazard,
      'loss must follow physical hazard contact after a real pickup');
    return true;
  }));

  const restart = stage.getByTestId(platformGameTestIds.restart);
  requirePlay(await restart.evaluate((node) => node.matches('button,[role="button"]')), 'restart must have a real button');
  await restart.click();
  await stage.focus();
  const restarted = await readScene(stage);
  requirePlay(sameStart(restarted, initial), 'restart must restore the player, pickup, status and score');

  let crossed = false;
  const wonPickup = observePickup(restarted, expectedCoinPoints);
  const won = await withKey(keyboard, 'ArrowRight', async () => {
    const approach = await waitForPlay(stage, restarted, 8000, 'the player did not reach the jump approach to the hazard', (current, previous) => {
      const score = wonPickup(current, previous);
      requirePlay(current.state === 'playing', 'the rightward approach must leave space to jump before the hazard');
      return score !== undefined && current.hazard.x - right(current.player) <= 26;
    });
    const afterJump = (current, previous) => {
      wonPickup(current, previous);
      const playerPath = sweep(previous.player, current.player);
      const overHazard = right(playerPath) >= current.hazard.x && playerPath.x <= right(current.hazard) &&
        Math.min(bottom(previous.player), bottom(current.player)) <= current.hazard.y + 3;
      crossed ||= overHazard;
      requirePlay(current.state !== 'lost', 'the controlled jump did not clear the hazard');
      if (current.state !== 'won') return false;
      requirePlay(crossed && current.player.x >= right(current.hazard) - 3 && touches(playerPath, current.goal) &&
        current.status !== initial.status && current.status !== lost.status,
      'winning needs a jump across the hazard and visible goal contact, with a distinct outcome');
      return true;
    };
    const afterLift = await withKey(keyboard, 'Space', () => waitForPlay(stage, approach, 2600,
      'the player did not jump during the approach', (current, previous) => afterJump(current, previous) ||
      approach.player.y - current.player.y >= 12));
    return afterLift.state === 'won' ? afterLift : waitForPlay(stage, afterLift, 8000, 'the visible goal did not complete the level', afterJump);
  });

  const expected = 'playable platform level';
  return { expected, actual: expected, play: {
    rightward: Math.round(moved.player.x - initial.player.x), leftward: Math.round(still.player.x - returned.player.x),
    jump: Math.round(ground.player.y - airborne.player.y), lostScore: lost.score, wonScore: won.score,
    pickupByContact: true, hazardByContact: true, restoredByRestart: true, clearedHazard: crossed, reachedGoal: true,
  } };
}

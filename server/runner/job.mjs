import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { build, version as esbuildVersion } from 'esbuild';
import { chromium } from 'playwright';
import JSZip from 'jszip';
import { parseFragment } from 'parse5';
import { allowedArtifactFiles, clockWitnesses, digest, entrypoint, plannedPptxExport, planInput, pptxPreviewLandmark, pptxPreviewTestIds, snapshot, sourcePath, validateRulePlan } from './contracts.mjs';
import { previewAsset, previewEntryReceipt, previewVerifier } from './preview-entry.mjs';
import { approvePptxDownload, approvedPptxExport, defaultFrameSandbox, deliverPptx, mediaTypes, pptxFileName, pptxOutputTag } from './preview-policy.mjs';
import { verifyPlatformPlay } from './platform-game.mjs';

const framework = new Set(['react', 'react-dom/client', 'react/jsx-runtime']);
const configDigest = digest({ esbuildVersion, entrypoint, format: 'iife', framework: [...framework], shell: 1 });

async function compile({ files, pptxExport }) {
  const source = snapshot(files);
  const presentation = pptxExport !== undefined;
  if (presentation && (!pptxFileName.test(pptxExport?.fileName) || typeof pptxExport?.trigger !== 'string' || !pptxExport.trigger.trim() || pptxExport.trigger.length > 120)) {
    throw new Error('Invalid presentation export configuration');
  }
  if (!source[entrypoint] || Object.keys(source).some((name) => !sourcePath.test(name))) {
    return { status: 'build_error', diagnostics: [{ text: `Expected only allowed source files and ${entrypoint}` }] };
  }
  try {
    const result = await build({
      entryPoints: [entrypoint], outfile: '/out/app.js', bundle: true, write: false,
      format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'silent', minify: presentation,
      plugins: [{
        name: 'workspace-files',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === 'entry-point') return { path: entrypoint, namespace: 'app-source' };
            if (args.namespace !== 'app-source') return;
            if (framework.has(args.path) || (presentation && args.path === 'pptxgenjs')) return;
            if (args.path.startsWith('./') || args.path.startsWith('../')) {
              const base = posix.join(posix.dirname(args.importer), args.path);
              const found = [base, `${base}.ts`, `${base}.tsx`, `${base}.css`]
                .find((name) => sourcePath.test(name) && Object.hasOwn(source, name));
              if (found) return { path: found, namespace: 'app-source' };
            }
            return { errors: [{ text: `Import not available: ${args.path}` }] };
          });
          builder.onLoad({ filter: /.*/, namespace: 'app-source' }, ({ path }) => ({
            contents: source[path], loader: posix.extname(path).slice(1), resolveDir: '/app',
          }));
        },
      }],
    });
    const artifact = Object.fromEntries(result.outputFiles.map((file) => [posix.basename(file.path), file.text]));
    artifact['index.html'] = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${presentation ? pptxOutputTag(pptxExport) : ''}<title>Generated application</title>${artifact['app.css'] ? '<link rel="stylesheet" href="app.css">' : ''}<script defer src="app.js"></script></head><body><div id="root"></div></body></html>`;
    const stable = snapshot(artifact);
    return { status: 'built', sourceDigest: digest(source), configDigest: presentation ? digest({ configDigest, pptxExport }) : configDigest,
      artifactDigest: digest(stable), artifact: stable };
  } catch (error) {
    if (!error.errors) throw error;
    return { status: 'build_error', diagnostics: error.errors.slice(0, 8).map(({ text, location }) => ({
      text, file: location?.file, line: location?.line, column: location?.column,
    })) };
  }
}

function locate(frame, target) {
  switch (target.by) {
    case 'role': return frame.getByRole(target.role, { name: target.name, exact: true });
    case 'label': return frame.getByLabel(target.name, { exact: true });
    case 'text': return frame.getByText(target.name, { exact: true });
    case 'testid': return frame.getByTestId(target.name);
  }
}

async function locateStepTarget(frame, target) {
  const locator = locate(frame, target);
  if (target.by !== 'label' || await locator.count()) return locator;

  // A select inside its native label also contributes its option text to getByLabel.
  // Match the actual associated label, excluding only the select's own descendants.
  const selects = frame.locator('select');
  const indices = await selects.evaluateAll((elements, name) => elements.flatMap((select, index) => {
    if (select.hasAttribute('aria-label') || select.hasAttribute('aria-labelledby')) return [];
    const matches = Array.from(select.labels ?? []).some((label) => {
      if (!label.contains(select)) return false;
      const copy = label.cloneNode(true);
      copy.querySelectorAll('select').forEach((element) => element.remove());
      return copy.textContent.replace(/\s+/gu, ' ').trim() === name;
    });
    return matches ? [index] : [];
  }), target.name);
  return indices.length === 1 ? selects.nth(indices[0]) : locator;
}

function xmlElements(source, tagName) {
  const result = [];
  const pending = [typeof source === 'string' ? parseFragment(source) : source];
  while (pending.length) {
    const node = pending.pop();
    if (node.tagName === tagName) result.push(node);
    for (let index = (node.childNodes?.length ?? 0) - 1; index >= 0; index--) pending.push(node.childNodes[index]);
  }
  return result;
}

async function verifyPresentationContent(zip, deck) {
  const attribute = (node, name) => node.attrs.find((entry) => entry.name === name)?.value;
  const text = (xml, name) => xmlElements(xml, name).map(({ childNodes }) =>
    childNodes.filter(({ nodeName }) => nodeName === '#text').map(({ value }) => value).join(''));
  const presentation = await zip.file('ppt/presentation.xml').async('string');
  const relationships = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  if (!relationships) throw new Error('PowerPoint is missing its slide order');
  const destinations = new Map(xmlElements(relationships, 'relationship').map((node) => [attribute(node, 'id'), attribute(node, 'target')]));
  const files = xmlElements(presentation, 'p:sldid').map((node) => destinations.get(attribute(node, 'r:id')));
  if (files.length !== deck.slides.length) throw new Error(`Expected ${deck.slides.length} PowerPoint slides, found ${files.length}`);
  for (const [index, { heading, description, paragraphs }] of deck.slides.entries()) {
    const path = files[index];
    const slide = typeof path === 'string' && /^slides\/slide[1-9]\d*\.xml$/u.test(path) && zip.file(`ppt/${path}`);
    if (!slide) throw new Error(`PowerPoint slide ${index + 1} is missing`);
    const shapes = xmlElements(await slide.async('string'), 'p:sp').map((shape, order) => {
      const position = xmlElements(shape, 'a:off')[0];
      const y = position ? Number(attribute(position, 'y')) : undefined;
      const x = position ? Number(attribute(position, 'x')) : undefined;
      const title = xmlElements(shape, 'p:ph').some((item) => ['title', 'ctrTitle'].includes(attribute(item, 'type')));
      return { y, x, order, title, paragraphs: xmlElements(shape, 'a:p').map((paragraph) => text(paragraph, 'a:t').join('').trim()) };
    });
    shapes.sort((left, right) => Number(right.title) - Number(left.title) ||
      (Number.isFinite(left.y) && Number.isFinite(right.y) ? left.y - right.y || left.x - right.x : 0) || left.order - right.order);
    const titles = shapes.filter((shape) => shape.title).flatMap((shape) => shape.paragraphs).filter(Boolean);
    const remaining = shapes.filter((shape) => !shape.title).flatMap((shape) => shape.paragraphs).filter(Boolean);
    const actualHeading = titles.length ? titles.join('\n') : remaining.shift();
    const matchesBody = paragraphs ? remaining.length === paragraphs.length && remaining.every((text, index) => text === paragraphs[index])
      : remaining.includes(description);
    if (actualHeading !== heading || !matchesBody) {
      throw new Error(`PowerPoint slide ${index + 1} does not match the expected outline text`);
    }
  }
  if (deck.title) {
    const properties = await zip.file('docProps/core.xml')?.async('string');
    if (!properties || text(properties, 'dc:title')[0] !== deck.title) throw new Error('PowerPoint title metadata does not match the preview title');
  }
  return files.length;
}

async function confirmDownload(page, target, step) {
  await target.click();
  const confirm = page.getByRole('button', { name: 'Download PPTX', exact: true });
  await confirm.waitFor({ timeout: 5500 });
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 5500 }), confirm.click()]);
  const actual = download.suggestedFilename();
  const file = await download.path();
  if ((await stat(file)).size > 2_000_000) throw new Error('PPTX download is oversized');
  const content = await readFile(file);
  const zip = await JSZip.loadAsync(content);
  const slides = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide[1-9]\d*\.xml$/.test(name)).length;
  if (!slides || !zip.file('[Content_Types].xml') || !zip.file('ppt/presentation.xml')) throw new Error('Download has no valid PowerPoint structure');
  const orderedSlides = step.deck ? await verifyPresentationContent(zip, step.deck) : slides;
  return { expected: step.value, actual, downloadDigest: createHash('sha256').update(content).digest('hex'), slides: orderedSlides };
}

const testTimeZone = 'Asia/Shanghai';
const clockRegionSelectors = { header: 'header,[role="banner"]', footer: 'footer,[role="contentinfo"]' };
const clockFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: testTimeZone, year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function localClockText(timestamp, pattern) {
  const parts = Object.fromEntries(clockFormatter.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return pattern.replace(/YYYY|MM|DD|HH|mm|ss/gu, (part) => ({
    YYYY: parts.year, MM: parts.month, DD: parts.day, HH: parts.hour, mm: parts.minute, ss: parts.second,
  })[part]);
}

async function generatedClockVisible(frame, layoutObserver, region, clock) {
  const computedStyles = ['display', 'visibility', 'overflow-x', 'overflow-y', 'font-style', 'font-weight', 'font-size', 'font-family',
    'direction', 'letter-spacing', 'word-spacing', 'clip-path'];
  const { strings, documents } = await layoutObserver.client.send('DOMSnapshot.captureSnapshot', { computedStyles, includeTextColorOpacities: true });
  const document = documents.find((item) => strings[item.documentURL] === layoutObserver.url);
  if (!document) throw new Error('The browser did not return the preview layout');
  const { nodes, layout, textBoxes } = document;
  const placement = new Map();
  layout.nodeIndex.forEach((node, index) => { if (!placement.has(node)) placement.set(node, index); });
  const style = (index, property) => strings[layout.styles[index]?.[property]];
  const emptyRoundClip = (css) => /^circle\(0(?:[a-z%]+)?(?:\s|\))/iu.test(css ?? '') ||
    /^ellipse\((?:0(?:[a-z%]+)?\s+|\S+\s+0(?:[a-z%]+)?(?:\s|\)))/iu.test(css ?? '');
  const inset = (css, width, height) => {
    const values = /^inset\(([^)]+)\)$/u.exec(css)?.[1].split(' round ', 1)[0].trim().split(/\s+/u);
    if (!values?.length || values.length > 4 || values.some((value) => !/^[+-]?(?:\d*\.)?\d+(?:px|%)?$/u.test(value))) return null;
    const [top, right = top, bottom = top, left = right] = values;
    const pixels = (value, size) => Number.parseFloat(value) * (value.endsWith('%') ? size / 100 : 1);
    return [pixels(top, height), pixels(right, width), pixels(bottom, height), pixels(left, width)];
  };
  const scope = (node) => {
    for (let parent = node; parent >= 0; parent = nodes.parentIndex[parent]) {
      const name = strings[nodes.nodeName[parent]];
      const attributes = nodes.attributes[parent] ?? [];
      const expectedRole = region === 'header' ? 'banner' : 'contentinfo';
      const role = attributes.some((attribute, index) => index % 2 === 0 && strings[attribute] === 'role' && strings[attributes[index + 1]] === expectedRole);
      if (name === region.toUpperCase() || role) return parent;
    }
    return -1;
  };
  const regionParts = new Map();
  for (const [boxIndex, index] of textBoxes.layoutIndex.entries()) {
    const node = layout.nodeIndex[index];
    const regionNode = scope(node);
    if (regionNode < 0 || style(index, 1) === 'hidden' || layout.textColorOpacities?.[index] === 0) continue;
    const [x, y, width, height] = textBoxes.bounds[boxIndex];
    const start = textBoxes.start[boxIndex];
    const text = strings[layout.text[index]]?.slice(start, start + textBoxes.length[boxIndex]);
    if (!text || width <= 0 || height <= 0) continue;
    let left = x, right = x + width, top = y, bottom = y + height;
    for (let parent = node; parent >= 0; parent = nodes.parentIndex[parent]) {
      const parentIndex = placement.get(parent);
      const display = style(parentIndex, 0);
      if (parentIndex === undefined || display === 'contents') continue;
      const [px, py, pw, ph] = layout.bounds[parentIndex];
      if (display !== 'inline' && ['hidden', 'clip', 'auto', 'scroll'].includes(style(parentIndex, 2))) { left = Math.max(left, px); right = Math.min(right, px + pw); }
      if (display !== 'inline' && ['hidden', 'clip', 'auto', 'scroll'].includes(style(parentIndex, 3))) { top = Math.max(top, py); bottom = Math.min(bottom, py + ph); }
      const clipPath = style(parentIndex, 11);
      if (emptyRoundClip(clipPath)) { right = left; break; }
      const bounds = inset(clipPath, pw, ph);
      if (bounds) {
        const [upper, far, lower, near] = bounds;
        left = Math.max(left, px + near); right = Math.min(right, px + pw - far);
        top = Math.max(top, py + upper); bottom = Math.min(bottom, py + ph - lower);
      }
    }
    if (left >= right || top >= bottom) continue;
    const entry = { text, x, width, left, right, y, height, pseudo: strings[nodes.nodeName[node]].startsWith('::'),
      font: [4, 5, 6, 7].map((slot) => style(index, slot)).join(' '),
      direction: style(index, 8), letterSpacing: style(index, 9), wordSpacing: style(index, 10) };
    if (!regionParts.has(regionNode)) regionParts.set(regionNode, []);
    regionParts.get(regionNode).push(entry);
  }
  return frame.locator('body').evaluate((_, { partsByRegion, clock }) => {
    const metrics = document.createElement('canvas').getContext('2d');
    const readable = (part, start, end) => {
      if (part.left <= part.x && part.right >= part.x + part.width) return true;
      metrics.font = part.font;
      metrics.letterSpacing = part.letterSpacing === 'normal' ? '0px' : part.letterSpacing;
      metrics.wordSpacing = part.wordSpacing === 'normal' ? '0px' : part.wordSpacing;
      const total = metrics.measureText(part.text).width;
      if (!total) return false;
      const offset = (index) => metrics.measureText(part.text.slice(0, index)).width / total * part.width;
      const leading = offset(start), trailing = offset(end);
      const x1 = part.x + (part.direction === 'rtl' ? part.width - trailing : leading);
      const x2 = part.x + (part.direction === 'rtl' ? part.width - leading : trailing);
      return x1 >= part.left - 0.5 && x2 <= part.right + 0.5;
    };
    for (const parts of partsByRegion) {
      const text = parts.map((part) => part.text).join('');
      for (let match = text.indexOf(clock); match >= 0; match = text.indexOf(clock, match + 1)) {
        let offset = 0, hasPseudo = false, previous;
        const visible = parts.every((part) => {
          const start = Math.max(match - offset, 0);
          const end = Math.min(match + clock.length - offset, part.text.length);
          offset += part.text.length;
          if (end <= start) return true;
          if (previous && (part.x < previous.x || part.y >= previous.y + previous.height || previous.y >= part.y + part.height)) return false;
          previous = part;
          hasPseudo ||= part.pseudo;
          return readable(part, start, end);
        });
        if (visible && hasPseudo) return true;
      }
    }
    return false;
  }, { partsByRegion: [...regionParts.values()], clock });
}

async function checkPaintedPreviewText(target) {
  const painted = await target.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let found = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const style = getComputedStyle(node.parentElement);
      if (style.visibility !== 'visible' || Number.parseFloat(style.fontSize) === 0 || style.color === 'transparent' ||
          /^(?:rgba|hsla)\(.*[,/]\s*0(?:\.0+)?%?\s*\)$/u.test(style.color)) return false;
      for (let owner = node.parentElement; owner; owner = owner.parentElement) {
        const inherited = getComputedStyle(owner);
        if (Number(inherited.opacity) === 0 || inherited.display === 'none' || inherited.contentVisibility === 'hidden' ||
            /\bopacity\(\s*0(?:\.0+)?%?\s*\)/u.test(inherited.filter)) return false;
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      if (![...range.getClientRects()].some(({ width, height }) => width > 0 && height > 0)) return false;
      found = true;
    }
    return found;
  });
  if (!painted) throw new Error('Expected visually rendered PowerPoint preview text');
}

async function requirePptxPreviewRegion(frame) {
  const landmark = frame.getByTestId(pptxPreviewLandmark);
  await landmark.waitFor({ state: 'visible' });
  if (await landmark.and(frame.getByRole('region', { name: /\S/u })).count() !== 1) {
    throw new Error('Expected one named PowerPoint slide preview region');
  }
  return landmark;
}

async function checkPptxPreviewDescendant(target) {
  if (!await target.evaluate((element, id) => {
    const region = element.closest(`[data-testid="${id}"]`);
    const feedback = 'output, [role="status"], [role="alert"], [role="log"], [role="alertdialog"], [aria-live]:not([aria-live="off"])';
    return region && region !== element && !element.closest(feedback);
  }, pptxPreviewLandmark)) {
    throw new Error('Expected PowerPoint content to belong to the slide preview region, outside feedback or status messages');
  }
}

async function checkLivePreviewText(frame, step) {
  const target = locate(await requirePptxPreviewRegion(frame), step.target);
  if (step.previewTextChange.startsWith('before-')) {
    const prior = await target.evaluateAll((elements) => elements.map((element) => [element.textContent.trim(), element.innerText?.trim()]));
    if (prior.length > 1) throw new Error('Expected a unique live preview content selector');
    if (prior[0]?.includes(step.value)) throw new Error('The expected preview text was already present before the interaction');
    return { expected: 'different before interaction', actual: 'different before interaction' };
  }
  await target.waitFor({ state: 'visible' }).catch((error) => {
    throw new Error(`Expected edited text at “${step.target.name}” in the actual slide preview`, { cause: error });
  });
  await checkPptxPreviewDescendant(target);
  await checkPaintedPreviewText(target);
  return { expected: step.value, actual: (await target.innerText()).trim() };
}

async function perform(frame, step, page, clockTime, layoutObserver) {
  if (step.previewTextChange) return checkLivePreviewText(frame, step);
  const previewOutput = step.target.by === 'testid' && Object.values(pptxPreviewTestIds).includes(step.target.name);
  const appendOutput = previewOutput && [pptxPreviewTestIds.appendHeading, pptxPreviewTestIds.appendBody].includes(step.target.name);
  const target = previewOutput && !appendOutput
    ? frame.getByTestId(pptxPreviewLandmark).getByTestId(step.target.name).first()
    : await locateStepTarget(frame, step.target);
  switch (step.action) {
    case 'platformer-play': return verifyPlatformPlay(target, page.keyboard, step.value === '' ? undefined : Number(step.value));
    case 'click': {
      if (!step.position) { await target.click(); return; }
      const bounds = await target.boundingBox();
      if (!bounds) throw new Error('Cannot position a click on an invisible target');
      const { x, y } = step.position;
      await target.click({ position: { x: x * bounds.width, y: y * bounds.height } });
      return;
    }
    case 'fill': {
      const field = step.target.by === 'label'
        ? target.locator('xpath=self::input|self::textarea|self::*[@contenteditable and @contenteditable!="false"]')
        : target;
      await field.fill(step.value);
      return;
    }
    case 'select': {
      if (step.value) {
        await target.selectOption({ label: step.value });
      } else {
        const emptyOption = target.locator('option[value=""]:enabled').first();
        const option = await emptyOption.elementHandle().catch(() => {
          throw new Error('The dropdown does not have a selectable empty option');
        });
        await target.selectOption(option);
      }
      return;
    }
    case 'press': await target.press(step.value); return;
    case 'visible':
      await (previewOutput ? target : target.filter({ visible: true }).first()).waitFor({ state: 'visible' });
      if (previewOutput) {
        await requirePptxPreviewRegion(frame);
        await checkPptxPreviewDescendant(target);
        await checkPaintedPreviewText(target);
      }
      return { expected: 'visible', actual: 'visible' };
    case 'hidden':
      if (appendOutput) {
        await target.waitFor({ state: 'detached' });
        return { expected: 'absent', actual: 'absent' };
      }
      await target.waitFor({ state: 'hidden' });
      return { expected: 'hidden', actual: 'hidden' };
    case 'text': {
      const actual = (await target.innerText()).trim();
      return { expected: step.value, actual };
    }
    case 'value': return { expected: step.value, actual: await target.inputValue() };
    case 'checked': return { expected: step.value, actual: await target.isChecked() ? 'checked' : 'unchecked' };
    case 'clock': {
      if (step.clockAbsent) {
        const selector = clockRegionSelectors[step.target.region];
        const value = localClockText(clockTime, step.value);
        const inDom = await frame.locator(selector).evaluateAll((regions, clock) => {
          const visuallyRendered = (node) => {
            if (getComputedStyle(node).visibility !== 'visible') return false;
            for (let parent = node; parent; parent = parent.parentElement) {
              const style = getComputedStyle(parent);
              if (style.opacity === '0' || style.display === 'none') return false;
            }
            return true;
          };
          const clips = (overflow) => ['hidden', 'clip', 'auto', 'scroll'].includes(overflow);
          const clippedTo = (rect, element) => {
            let { left, top, right, bottom } = rect;
            for (let container = element; container; container = container.parentElement) {
              const style = getComputedStyle(container);
              if (style.display === 'inline' || style.display === 'contents') continue;
              const bounds = container.getBoundingClientRect();
              if (clips(style.overflowX)) {
                left = Math.max(left, bounds.left + container.clientLeft);
                right = Math.min(right, bounds.left + container.clientLeft + container.clientWidth);
              }
              if (clips(style.overflowY)) {
                top = Math.max(top, bounds.top + container.clientTop);
                bottom = Math.min(bottom, bounds.top + container.clientTop + container.clientHeight);
              }
              if (right <= left || bottom <= top) return false;
            }
            return right > left && bottom > top;
          };
          const visibleBox = (node, owner) => [...node.getClientRects()].some((rect) => clippedTo(rect, owner));
          const renderedParts = (node, parts) => {
            if (node.nodeType === Node.TEXT_NODE) {
              const owner = node.parentElement;
              if (!owner || !visuallyRendered(owner)) return;
              const bounds = document.createRange();
              bounds.selectNodeContents(node);
              if (!visibleBox(bounds, owner)) return;
              parts.push({ text: node.textContent, visible: (offset, length) => {
                const range = document.createRange();
                for (let position = offset; position < offset + length; position++) {
                  range.setStart(node, position);
                  range.setEnd(node, position + 1);
                  if (!visibleBox(range, owner)) return false;
                }
                return true;
              } });
              return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE || node.matches('select,textarea,script,style')) return;
            for (const child of node.childNodes) renderedParts(child, parts);
          };
          return regions.some((region) => {
            const parts = [];
            renderedParts(region, parts);
            const contents = parts.map(({ text }) => text).join('');
            for (let match = contents.indexOf(clock); match >= 0; match = contents.indexOf(clock, match + 1)) {
              let start = 0;
              if (parts.every(({ text, visible }) => {
                const from = Math.max(start, match);
                const to = Math.min(start + text.length, match + clock.length);
                const shown = to <= from || visible(from - start, to - from);
                start += text.length;
                return shown;
              })) return true;
            }
            const controls = region.querySelectorAll('input:not([type="hidden"]):not([type="password"]),textarea,select,svg text');
            return [...controls].filter((control) => visuallyRendered(control) && visibleBox(control, control.parentElement)).some((control) => {
              const displayed = control instanceof HTMLSelectElement
                ? [...control.selectedOptions].map((option) => option.text).join(' ')
                : control.value || control.placeholder || control.textContent;
              return displayed?.includes(clock);
            });
          });
        }, value);
        const displayed = inDom || await generatedClockVisible(frame, layoutObserver, step.target.region, value);
        return { expected: `absent from ${step.target.region}`, actual: displayed ? value : `absent from ${step.target.region}` };
      }
      await target.waitFor({ state: 'visible' });
      if (step.target.region) {
        const observedRegion = await target.evaluate((element) => {
          const region = element.closest('header,[role="banner"],footer,[role="contentinfo"]');
          if (region?.matches('header,[role="banner"]')) return 'header';
          if (region?.matches('footer,[role="contentinfo"]')) return 'footer';
          return null;
        });
        if (observedRegion !== step.target.region) {
          throw new Error(`Expected clock output in ${step.target.region}; found ${observedRegion ?? 'no matching region'}`);
        }
      }
      const actual = (await target.innerText()).trim();
      return { expected: localClockText(clockTime, step.value), actual };
    }
    case 'download': return confirmDownload(page, target, step);
  }
}

async function verify({ artifact, artifactDigest, plan, cases: legacyCases, requirementsDigest: legacyDigest, inspectControl }) {
  if (digest(snapshot(artifact)) !== artifactDigest || Object.keys(artifact).some((name) => !allowedArtifactFiles.includes(name))) {
    throw new Error('Artifact digest or manifest mismatch');
  }
  if (plan !== undefined && (legacyCases !== undefined || legacyDigest !== undefined)) throw new Error('Ambiguous verification plan');
  const inspect = inspectControl !== undefined;
  const inspection = typeof inspectControl === 'string' ? { name: inspectControl, navigation: [] } : inspectControl;
  const validControl = (label) => typeof label === 'string' && Boolean(label.trim()) && label.length <= 140;
  if (inspect && (!inspection || !validControl(inspection.name) || !Array.isArray(inspection.navigation) || inspection.navigation.length > 6 ||
      !inspection.navigation.every(validControl) || plan !== undefined || legacyCases !== undefined || legacyDigest !== undefined)) {
    throw new Error('Control inspection requires one exact control name and no verification plan');
  }
  const frozen = plan === undefined ? null : validateRulePlan(plan);
  const exportRule = frozen ? plannedPptxExport(frozen) : undefined;
  if (!inspect && digest(approvedPptxExport(artifact) ?? null) !== digest(exportRule ?? null)) throw new Error('Preview and accepted delivery capabilities differ');
  const downloadName = exportRule?.fileName;
  const cases = inspect ? [{ steps: [] }] : frozen?.cases ?? legacyCases;
  const requirementsDigest = frozen?.digest ?? legacyDigest;
  if (!cases?.length) throw new Error('Verification plan is empty');
  if (!frozen && !inspect) planInput.parse({ question: '', goal: 'verification', cases });
  const needsFullViewport = cases.some(({ steps }) => steps.some(({ action, position }) => action === 'platformer-play' || position));
  const token = randomUUID();
  const options = {};
  const harness = createServer((req, res) => {
    if (req.url !== '/harness') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': mediaTypes['index.html'] });
    const bridge = downloadName ? `<button type="button" id="verified-download" hidden>Download PPTX</button><script>const deliverPptx = ${deliverPptx.toString()};
      const approvePptxDownload = ${approvePptxDownload.toString()};
      const confirm = document.getElementById('verified-download');
      let proposed;
      window.addEventListener('message', (event) => {
        const frame = document.querySelector('iframe[title="app"]');
        if (event.origin === 'null' && event.source === frame?.contentWindow && event.data?.token === ${JSON.stringify(token)} &&
            event.data.type === 'workbench-preview-download' && event.data.fileName === ${JSON.stringify(downloadName)}) {
          proposed = event.data;
          confirm.hidden = false;
        }
      });
      confirm.addEventListener('click', (event) => {
        if (!event.isTrusted || !proposed) return;
        approvePptxDownload(event, proposed);
        proposed = undefined;
        confirm.hidden = true;
      });</script>` : '';
    const gameViewport = needsFullViewport ? ' style="display:block;width:100%;height:95vh;border:0"' : '';
    res.end(`${bridge}<iframe title="app"${gameViewport} sandbox="${defaultFrameSandbox}" referrerpolicy="no-referrer" src="${options.previewOrigin}/artifact/index.html"></iframe>`);
  });
  const preview = createServer((req, res) => {
    const name = req.url?.match(/^\/artifact\/([a-z.-]+)$/)?.[1];
    const entry = name && previewAsset(artifact, name, options);
    if (!entry) { res.writeHead(404).end(); return; }
    res.writeHead(200, { ...entry.headers, 'Content-Type': entry.type });
    res.end(entry.content);
  });
  let browser;
  try {
    const servers = [harness, preview];
    await Promise.all(servers.map((server) => once(server.listen(0, '127.0.0.1'), 'listening')));
    Object.assign(options, { previewOrigin: `http://localhost:${preview.address().port}`,
      parentOrigin: `http://127.0.0.1:${harness.address().port}`, token });
    const allowedOrigins = new Set([options.parentOrigin, options.previewOrigin]);
    browser = await chromium.launch({ chromiumSandbox: true, timeout: 15_000 });
    const results = [];
    for (const item of cases) {
      const clockChecks = clockWitnesses(item.steps);
      const timedClicks = new Set(clockChecks.values());
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: frozen?.delivery === 'pptx',
        ...(timedClicks.size ? { timezoneId: testTimeZone } : {}) });
      const checks = [];
      let error;
      const runtimeErrors = [];
      try {
        await context.route('**/*', (route) => {
          const url = new URL(route.request().url());
          return allowedOrigins.has(url.origin) ? route.continue() : route.abort();
        });
        const page = await context.newPage();
        page.setDefaultTimeout(3200);
        let clockTime;
        if (timedClicks.size) {
          clockTime = Date.UTC(2032, 0, 1) + 1000 * randomInt(24 * 60 * 60);
          await page.clock.setFixedTime(clockTime);
        }
        page.on('pageerror', (failure) => runtimeErrors.push(failure.message.slice(0, 250)));
        await page.addInitScript(({ token, parentOrigin }) => {
          if (location.origin !== parentOrigin) return;
          window.addEventListener('message', (event) => {
            const frame = document.querySelector('iframe[title="app"]');
            if (event.origin !== 'null' || event.source !== frame?.contentWindow || event.data?.token !== token) return;
            if (event.data.type === 'workbench-preview-ready') frame.dataset.previewReady = 'true';
            if (event.data.type === 'workbench-preview-failed') frame.dataset.previewReady = 'false';
            if (event.data.type === 'workbench-preview-loading-unconfirmed') frame.dataset.previewReady = 'ambiguous';
            if (event.data.type === 'workbench-preview-starting') delete frame.dataset.previewReady;
          });
        }, { token, parentOrigin: options.parentOrigin });
        await page.goto(`${options.parentOrigin}/harness`, { timeout: 6000 });
        const ready = await page.locator('iframe[data-preview-ready]').getAttribute('data-preview-ready', { timeout: 8000 }).catch(() => null);
        if (ready !== 'true' && ready !== 'ambiguous') throw new Error(ready === 'false' ? 'The preview reported a startup failure' : 'The preview did not become ready');
        const frame = page.frameLocator('iframe[title="app"]');
        if (inspect) {
          const target = (name, roles) => {
            const byRole = roles.map((role) => frame.getByRole(role, { name, exact: true }));
            return { locator: byRole.reduce((all, locator) => all.or(locator)),
              readRole: async () => roles[(await Promise.all(byRole.map((locator) => locator.count()))).findIndex((count) => count === 1)] };
          };
          const navigationRoles = ['button', 'menuitem', 'link', 'tab', 'switch', 'checkbox', 'radio'];
          const navigation = [];
          for (const label of inspection.navigation) {
            const { locator, readRole } = target(label, navigationRoles);
            if (await locator.count() !== 1) return { status: 'control_unreachable', artifactDigest, at: label };
            navigation.push({ role: await readRole(), name: label });
            try { await locator.click(); } catch { return { status: 'control_unreachable', artifactDigest, at: label }; }
          }
          const { locator, readRole } = target(inspection.name, [...navigationRoles, 'textbox', 'spinbutton', 'combobox']);
          await locator.first().waitFor({ state: 'visible', timeout: 1200 }).catch(() => {});
          if (runtimeErrors.length) throw new Error('The saved application reported an error during control inspection');
          const matches = await locator.count();
          const control = matches === 1 ? { name: inspection.name, role: await readRole() } : null;
          return { status: 'control_inspected', artifactDigest, matches, navigation, control };
        }
        let layoutObserver;
        if (item.steps.some(({ clockAbsent }) => clockAbsent)) {
          const view = await page.locator('iframe[title="app"]').elementHandle();
          const appFrame = await view.contentFrame();
          const client = await context.newCDPSession(appFrame).catch(() => context.newCDPSession(page));
          layoutObserver = { client, url: appFrame.url() };
          await view.dispose();
        }
        for (const [index, step] of item.steps.entries()) {
          if (timedClicks.has(index)) {
            clockTime += 95_831_000;
            await page.clock.setFixedTime(clockTime);
          }
          const check = await perform(frame, step, page, clockTime, layoutObserver);
          if (!check) continue;
          checks.push(check);
          if (check.actual !== check.expected) break;
        }
        if (await page.locator('iframe[title="app"]').evaluate((element) => !element.dataset.previewReady || element.dataset.previewReady === 'false')) {
          throw new Error('The preview returned to an explicit startup or failure state before checks completed');
        }
      } catch (failure) {
        error = failure.message.slice(0, 500);
      } finally {
        await context.close();
      }
      const passed = !error && !runtimeErrors.length && checks.length > 0 && checks.every(({ expected, actual }) => expected === actual);
      results.push({ id: item.id, ...(frozen ? { ruleId: item.ruleId } : {}), title: item.title, passed, checks, runtimeErrors, error });
    }
    return { status: results.every((item) => item.passed) ? 'verified' : 'check_failed', artifactDigest, requirementsDigest,
      verifier: previewVerifier, preview: previewEntryReceipt(artifact), results };
  } finally {
    await browser?.close();
    await Promise.all([harness, preview].map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

const input = await new Promise((resolve, reject) => {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
    if (Buffer.byteLength(raw) > 2_000_000) reject(new Error('Job input is oversized'));
  });
  process.stdin.on('end', () => resolve(raw));
  process.stdin.on('error', reject);
});

try {
  const operation = process.argv[2];
  if (!['build', 'verify'].includes(operation)) throw new Error('Unknown isolated job');
  const job = operation === 'build' ? compile : verify;
  console.log(JSON.stringify(await job(JSON.parse(input))));
} catch (error) {
  const lines = error.message.split('\n').filter((line) => !line.includes('<launching>'));
  console.error(lines.join('\n').slice(0, 1800));
  process.exitCode = 1;
}

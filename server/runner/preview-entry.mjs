import { parse } from 'parse5';
import { digest } from './contracts.mjs';
import { approvePptxDownload, approvedPptxExport, defaultFrameSandbox, deliverPptx, mediaTypes, previewHeaders } from './preview-policy.mjs';

export const readyFile = 'preview-ready.js';
export const previewVerifier = 'playwright-1.65.1-v2';
const readyScript = (token, parentOrigin, exportRule) => `(() => {
  const bundle = new URL('app.js', window.location.href).href;
  const announce = window.parent.postMessage.bind(window.parent);
${exportRule ? `  let exportDeadline = 0;
  const now = performance.now.bind(performance);
  window.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    const button = event.composedPath().find((element) => element instanceof Element && element.matches('button, [role="button"]'));
    const label = (button?.getAttribute('aria-label') ?? button?.textContent ?? '').trim().replace(/\\s+/g, ' ');
    exportDeadline = label === ${JSON.stringify(exportRule.trigger)} ? now() + 5000 : 0;
  }, true);
  Object.defineProperty(window, 'workbenchDownloadPptx', { value: (fileName, bytes) => {
    if (now() > exportDeadline || !exportDeadline) throw new Error('Click the export button to save a presentation');
    if (fileName !== ${JSON.stringify(exportRule.fileName)}) throw new Error('The requested file is outside the verified download');
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength < 22 || bytes.byteLength > 2000000 || new DataView(bytes).getUint32(0, false) !== 0x504b0304) {
      throw new Error('The generated presentation is too large or unreadable');
    }
    exportDeadline = 0;
    announce({ type: 'workbench-preview-download', token: ${JSON.stringify(token)}, fileName, bytes }, ${JSON.stringify(parentOrigin)}, [bytes]);
  } });\n` : ''}
  let ready = false;
  let failed = false;
  let painted = false;
  let startupState = '';
  const controls = 'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]';
  const observer = new MutationObserver(check);
  const animationEndings = new WeakMap();
  function emit(type) {
    announce({ type, token: ${JSON.stringify(token)} }, ${JSON.stringify(parentOrigin)});
  }
  function report(type) {
    observer.disconnect();
    window.removeEventListener('animationend', check, true);
    window.removeEventListener('transitionend', check, true);
    window.removeEventListener('resize', check);
    emit(type);
  }
  function isBundle(target) { return target?.tagName === 'SCRIPT' && target.src === bundle; }
  function fail() {
    if (failed) return;
    failed = true;
    report('workbench-preview-failed');
  }
  function isVisible(element) {
    if (element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false;
    return Array.from(element.getClientRects()).some(({ width, height }) => width > 0 && height > 0);
  }
  function isUsableControl(control) {
    return !control.matches(':disabled') && !control.closest('[aria-disabled="true"], [hidden], [inert]');
  }
  function hasVisibleContent(root) {
    if (Array.from(root.querySelectorAll('img, svg, canvas, video, audio, iframe')).some((media) => !media.closest(controls) && isVisible(media))) return true;
    const textNodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = textNodes.nextNode(); node; node = textNodes.nextNode()) {
      const element = node.parentElement;
      if (!node.textContent.trim() || element.closest(controls) || !isVisible(element)) continue;
      range.selectNodeContents(node);
      if (Array.from(range.getClientRects()).some(({ width, height }) => width > 0 && height > 0)) return true;
    }
    return false;
  }
  function startupSignal(root, usable) {
    const pending = '[data-app-preview-startup="pending"], [aria-busy="true"], progress:not([value]), [role="progressbar"]:not([aria-valuenow])';
    if (root.matches(pending) || (root.children.length === 1 && root.firstElementChild.matches(pending))) return 'starting';
    const loadingText = /^(?:loading(?:\\s+(?:(?:the|your|generated|requested)\\s+)?(?:app(?:lication)?|preview))?|正在加载(?:应用|预览)?|加载中|请稍候)(?:[.。…]{1,3})?$/i;
    if (loadingText.test(root.innerText.trim())) return 'starting';
    const text = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = text.nextNode(); node; node = text.nextNode()) {
      if (!loadingText.test(node.textContent.trim())) continue;
      const element = node.parentElement;
      if (!isVisible(element) || element.closest(controls)) continue;
      if (!usable && element.closest('[role="status"]')) return 'starting';
      if (usable && !element.closest('aside, [role="complementary"]')) return 'loading-unconfirmed';
    }
    return '';
  }
  function check() {
    if (!painted || failed) return;
    const root = document.getElementById('root');
    if (!root) return;
    const visibleControls = Array.from(root.querySelectorAll(controls)).filter(isVisible);
    const applicationControls = visibleControls.filter((control) => !control.matches('a[href]:not([role="button"])'));
    const usable = applicationControls.length
      ? applicationControls.some(isUsableControl) : visibleControls.some(isUsableControl) || hasVisibleContent(root);
    const startup = startupSignal(root, usable);
    if (ready) {
      if (startup !== 'starting') return;
      ready = false;
    }
    if (startup !== startupState) {
      startupState = startup;
      emit('workbench-preview-' + (startup || 'startup-cleared'));
    }
    if (usable && !startup) {
      ready = true;
      emit('workbench-preview-ready');
      return;
    }
    for (const animation of document.getAnimations()) {
      const ending = animation.finished;
      if (animationEndings.get(animation) === ending) continue;
      animationEndings.set(animation, ending);
      ending.then(check, check);
    }
  }
  window.addEventListener('error', (event) => { if (event.target === window || isBundle(event.target)) fail(); }, true);
  window.addEventListener('unhandledrejection', fail);
  window.addEventListener('animationend', check, true);
  window.addEventListener('transitionend', check, true);
  window.addEventListener('resize', check);
  document.addEventListener('DOMContentLoaded', () => {
    if (failed) return;
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
    requestAnimationFrame(() => requestAnimationFrame(() => { painted = true; check(); }));
  }, { once: true });
})();`;

function withReadySignal(html) {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const root = document.childNodes.find((node) => node.tagName === 'html');
  const head = root?.childNodes.find((node) => node.tagName === 'head');
  const doctype = document.childNodes.find((node) => node.nodeName === '#documentType');
  const position = head?.sourceCodeLocation?.startTag?.endOffset ?? root?.sourceCodeLocation?.startTag?.endOffset
    ?? doctype?.sourceCodeLocation?.endOffset ?? 0;
  return `${html.slice(0, position)}<script src="${readyFile}"></script>${html.slice(position)}`;
}

export function previewAsset(artifact, name, { previewOrigin, parentOrigin, token }) {
  if (name !== readyFile && (!Object.hasOwn(mediaTypes, name) || !Object.hasOwn(artifact, name))) return null;
  const headers = previewHeaders(previewOrigin);
  headers['Content-Security-Policy'] += `; frame-ancestors ${parentOrigin}`;
  const type = mediaTypes[name === readyFile ? 'app.js' : name];
  const content = name === readyFile ? readyScript(token, parentOrigin, approvedPptxExport(artifact))
    : name === 'index.html' ? withReadySignal(artifact[name]) : artifact[name];
  return { headers, type, content };
}

// Normalize only request-scoped values. The built JS, CSS and wrapped HTML keep their exact bytes.
const canonical = { previewOrigin: 'https://preview.invalid', parentOrigin: 'https://workbench.invalid', token: 'preview-receipt' };
const wrapperDigest = digest({ frameSandbox: defaultFrameSandbox,
  shell: previewAsset({ 'index.html': '<!doctype html><html><head></head><body></body></html>' }, 'index.html', canonical),
  readinessScript: previewAsset({}, readyFile, canonical),
});

export function previewEntryReceipt(artifact) {
  const entries = [readyFile, ...Object.keys(artifact)].sort().map((name) => {
    const { content, headers, type } = previewAsset(artifact, name, canonical);
    return { name, contentDigest: digest(content), headersDigest: digest({ ...headers, 'Content-Type': type }) };
  });
  return { schema: 'preview-entry/v1', wrapperDigest, entries, entryDigest: digest(entries),
    ...(approvedPptxExport(artifact) ? { deliveryHandlerDigest: digest([deliverPptx.toString(), approvePptxDownload.toString()]) } : {}) };
}

export function previewReceiptMatches(artifact, receipt) {
  return receipt && digest(receipt) === digest(previewEntryReceipt(artifact));
}

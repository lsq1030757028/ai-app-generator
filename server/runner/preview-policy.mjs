export const defaultFrameSandbox = 'allow-scripts';
export const pptxFileName = /^[\w .-]{1,90}\.pptx$/i;
export const defaultPptxFileName = 'presentation.pptx';
export const supportedAppRuntime = 'in-memory';
export const pptxOutputTag = ({ fileName, trigger }) => `<meta name="workbench-pptx" content="${fileName}" data-trigger="${encodeURIComponent(trigger)}">`;

export function approvedPptxExport(artifact) {
  const match = artifact['index.html']?.match(/<meta name="workbench-pptx" content="([\w .-]{1,90}\.pptx)" data-trigger="([^"]+)">/i);
  return match ? { fileName: match[1], trigger: decodeURIComponent(match[2]) } : undefined;
}

export function deliverPptx({ fileName, bytes }) {
  if (typeof fileName !== 'string' || !/^[\w .-]{1,90}\.pptx$/i.test(fileName) || !(bytes instanceof ArrayBuffer) || bytes.byteLength < 22 || bytes.byteLength > 2_000_000) return false;
  const signature = new DataView(bytes).getUint32(0, false);
  if (signature !== 0x504b0304) return false;
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function approvePptxDownload(event, proposal) {
  return event.isTrusted && deliverPptx(proposal);
}

export function previewHeaders(origin) {
  return {
    'Content-Security-Policy': `sandbox ${defaultFrameSandbox}; default-src 'none'; script-src ${origin}; style-src ${origin}; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
}

export const mediaTypes = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
};

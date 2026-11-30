import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { compileAppSpec } from './runner/appspec/compiler.mjs';
import { entrypoint } from './runner/contracts.mjs';

const examples = [
  {
    id: 'temperature',
    title: '温度换算',
    description: '输入摄氏温度，换算成华氏温度。试试 37 °C。',
    spec: {
      schemaVersion: 1, catalogVersion: 'core@1', title: '摄氏转华氏',
      state: [{ id: 'celsius', initial: '' }, { id: 'result', initial: '' }],
      view: [
        { id: 'input', kind: 'number-input', label: '摄氏温度', state: 'celsius' },
        { id: 'convert', kind: 'button', label: '换算', action: 'calculate' },
        { id: 'output', kind: 'result', state: 'result', testId: 'temperature-output' },
      ],
      actions: [{ id: 'calculate', kind: 'linear-number', input: 'celsius', output: 'result',
        factor: 1.8, offset: 32, digits: 2, minimum: -273.15, unit: ' °F', invalidText: '请输入不低于绝对零度的温度。' }],
      bindings: [{ rule: 'temperature.conversion', target: 'calculate' }],
    },
    required: [{ rule: 'temperature.conversion', capability: 'linear-number' }],
  },
  {
    id: 'checklist',
    title: '活动准备清单',
    description: '勾选或取消勾选准备事项，剩余数量会实时更新。',
    spec: {
      schemaVersion: 1, catalogVersion: 'core@1', title: '活动准备清单',
      state: [{ id: 'venue', initial: false }, { id: 'guests', initial: false }, { id: 'materials', initial: false }],
      view: [
        { id: 'venue-item', kind: 'checkbox', label: '确认活动场地', state: 'venue' },
        { id: 'guests-item', kind: 'checkbox', label: '发送参与通知', state: 'guests' },
        { id: 'materials-item', kind: 'checkbox', label: '准备现场物料', state: 'materials' },
        { id: 'remaining-output', kind: 'count-result', action: 'remaining', testId: 'remaining-count' },
      ],
      actions: [{ id: 'remaining', kind: 'count-boolean', states: ['venue', 'guests', 'materials'], match: false, suffix: ' 项待完成' }],
      bindings: [{ rule: 'checklist.remaining', target: 'remaining' }],
    },
    required: [{ rule: 'checklist.remaining', capability: 'count-boolean' }],
  },
];

const ticketFor = (id) => createHash('sha256').update('public-app-example/v1/' + id).digest('base64url');
const examplesByTicket = new Map(examples.map((example) => [ticketFor(example.id), example]));
const artifacts = new Map();

export function listPublicExamples(previewOrigin) {
  return examples.map(({ id, title, description }) => ({
    id, title, description, url: new URL('/p/' + ticketFor(id) + '/index.html', previewOrigin).href,
  }));
}

export function publicExampleArtifact(ticket) {
  const example = examplesByTicket.get(ticket);
  if (!example) return undefined;
  if (!artifacts.has(ticket)) {
    const compiled = compileAppSpec(example.spec, example.required);
    if (compiled.status !== 'compiled' || Object.keys(compiled.files).length !== 1) {
      throw new Error('Public example spec must compile to one entry point');
    }
    const bundle = buildSync({
      stdin: { contents: compiled.files[entrypoint], loader: 'tsx', resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
      bundle: true, write: false, minify: true, format: 'iife', platform: 'browser', jsx: 'automatic',
    }).outputFiles[0].text;
    const artifact = {
      'index.html': '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>示例应用</title><link rel="stylesheet" href="app.css"><script defer src="app.js"></script></head><body><div id="root"></div></body></html>',
      'app.js': bundle,
      'app.css': 'body{margin:0;padding:1rem;color:#212238;background:#fafaff;font:16px/1.55 system-ui,sans-serif}main{max-width:38rem;margin:auto}h1{margin-top:0}label{display:block;margin:.65rem 0}input,button{font:inherit}input[type=number]{display:block;width:min(14rem,100%);margin:.3rem 0 .7rem;padding:.5rem;border:1px solid #8878ad;border-radius:.45rem}input[type=checkbox]{margin-right:.55rem;accent-color:#5e40ba}button{border:0;border-radius:.45rem;padding:.5rem .9rem;background:#5e40ba;color:white;cursor:pointer}[aria-live]{display:block;margin-top:.65rem;font-weight:700}',
    };
    artifacts.set(ticket, { artifact, readinessToken: ticket });
  }
  return artifacts.get(ticket);
}

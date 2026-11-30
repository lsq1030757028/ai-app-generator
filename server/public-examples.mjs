import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { pptxOutputTag } from './runner/preview-policy.mjs';

const examples = [
  {
    id: 'ledger',
    title: '家庭记账本',
    description: '录入日常收支，按月查看结余和支出分类。',
    request: '做一个家庭记账本。录入收入和支出，按月份和分类筛选，查看各月收支、结余和分类占比。账目可以编辑和删除。',
    checks: ['同月收入和支出汇总', '按月份与分类筛选', '编辑和删除账目'],
  },
  {
    id: 'nutrition',
    title: '健身每日摄入营养生成器',
    description: '输入身高和体重，查看示例工具计算的每日热量和营养素。',
    request: '做一个健身营养计算网页。输入身高和体重，按公式计算每日热量、蛋白质、碳水和脂肪，并显示结果。',
    checks: ['校验身高和体重的输入', '根据输入重新计算', '展示热量和三类营养素结果'],
  },
  {
    id: 'ppt',
    title: 'PPT 制作工具',
    description: '填写演示标题和逐页大纲，预览演示文稿，再下载 PPTX。',
    request: '做一个轻量 PPT 制作工具。输入演示标题和逐页大纲，预览生成内容；允许追加一页或调整内容，并导出 PPTX 文件。',
    checks: ['生成并编辑逐页内容', '更新后核对预览', '下载可打开的 PPTX'],
    export: { fileName: 'presentation.pptx', trigger: '导出 PPTX' },
  },
];

const ticketFor = (id) => createHash('sha256').update('public-app-example/v1/' + id).digest('base64url');
const examplesByTicket = new Map(examples.map((example) => [ticketFor(example.id), example]));
const artifacts = new Map();

export function listPublicExamples(previewOrigin) {
  return examples.map(({ id, title, description, request, checks, export: delivery }) => {
    const ticket = ticketFor(id);
    return {
      id, title, description, request, checks, versionLabel: '版本 1 · 公开示例',
      url: new URL('/p/' + ticket + '/index.html', previewOrigin).href,
      ...(delivery ? { downloadName: delivery.fileName, readinessToken: ticket } : {}),
    };
  });
}

export function publicExampleArtifact(ticket) {
  const example = examplesByTicket.get(ticket);
  if (!example) return undefined;
  if (!artifacts.has(ticket)) {
    // Build the fixed public source tree. A request never supplies source or module paths.
    const exampleRoot = fileURLToPath(new URL('./public-example-sources/' + example.id + '/', import.meta.url));
    const result = buildSync({
      absWorkingDir: exampleRoot, entryPoints: ['src/main.tsx'], outfile: 'app.js',
      bundle: true, write: false, minify: true, format: 'iife', platform: 'browser', jsx: 'automatic',
    });
    const artifact = Object.fromEntries(result.outputFiles.map((file) => [basename(file.path), file.text]));
    const styles = artifact['app.css'] ? '<link rel="stylesheet" href="app.css">' : '';
    const pptx = example.export ? pptxOutputTag(example.export) : '';
    artifact['index.html'] = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1"><title>示例应用</title>' +
      pptx + styles + '<script defer src="app.js"></script></head><body><div id="root"></div></body></html>';
    artifacts.set(ticket, { artifact, readinessToken: ticket });
  }
  return artifacts.get(ticket);
}

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { approvePptxDownload, defaultFrameSandbox } from '../server/runner/preview-policy.mjs';
import { PreviewHeading, ProjectTitle, WorkbenchMasthead } from './workbench-layout.jsx';

export function readExampleRoute(hash) {
  const match = /^#examples(?:\/([a-zA-Z0-9_-]+))?$/u.exec(hash);
  return match ? { id: match[1] ?? null } : null;
}

function isolatedPreviewUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin !== window.location.origin &&
      !url.username && !url.password && /^\/p\/[A-Za-z0-9_-]{43}\/index\.html$/u.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

function ExamplePreview({ example }) {
  const frame = useRef(null);
  const [attempt, setAttempt] = useState(0);
  const [previewStatus, setPreviewStatus] = useState('loading');
  const [download, setDownload] = useState(null);
  const [downloadError, setDownloadError] = useState(false);

  useLayoutEffect(() => {
    const token = example.readinessToken ?? new URL(example.url).pathname.split('/')[2];
    function onMessage(event) {
      if (event.origin !== 'null' || event.source !== frame.current?.contentWindow || event.data?.token !== token) return;
      const { type, fileName, bytes } = event.data;
      if (type === 'workbench-preview-ready') setPreviewStatus('ready');
      if (type === 'workbench-preview-failed') setPreviewStatus('failed');
      if (type === 'workbench-preview-download' && example.downloadName && fileName === example.downloadName &&
          bytes instanceof ArrayBuffer && bytes.byteLength <= 2_000_000) {
        setDownload({ fileName, bytes });
        setDownloadError(false);
      }
    }
    window.addEventListener('message', onMessage);
    const timeout = setTimeout(() => setPreviewStatus((status) => status === 'loading' ? 'failed' : status), 8000);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener('message', onMessage);
    };
  }, [attempt, example]);

  function reload() {
    setPreviewStatus('loading');
    setDownload(null);
    setDownloadError(false);
    setAttempt((current) => current + 1);
  }

  const checks = Array.isArray(example.checks) ? example.checks.filter((check) => typeof check === 'string' && check.trim()) : [];
  return <section className="preview" aria-labelledby="example-preview-heading">
    <PreviewHeading id="example-preview-heading" />
    {example.versionLabel && <p className="preview-version">正在查看 {example.versionLabel}</p>}
    <iframe key={attempt} ref={frame} src={example.url} title={example.title + '案例预览'}
      sandbox={defaultFrameSandbox} referrerPolicy="no-referrer" onError={() => setPreviewStatus('failed')} />
    {previewStatus === 'loading' && <p className="preview-version" role="status">正在加载应用预览…</p>}
    {previewStatus === 'failed' && <p className="preview-version" role="status">预览状态暂未确认。若应用无法操作，可以重新加载。</p>}
    {download && <div className="preview-actions" role="group" aria-label="演示文稿下载">
      <button type="button" onClick={(event) => {
        if (!event.isTrusted) return;
        setDownloadError(!approvePptxDownload(event, download));
        setDownload(null);
      }}>下载 PPTX</button>
      <span>{download.fileName}</span>
      <button type="button" className="secondary" onClick={() => setDownload(null)}>取消下载</button>
    </div>}
    {downloadError && <p className="error" role="alert">文件无法打开。可以返回应用重新导出。</p>}
    <div className="preview-actions">
      <button type="button" className="secondary" aria-describedby="example-reload-note" onClick={reload}>重新加载预览</button>
    </div>
    <p id="example-reload-note" className="preview-version">重新加载会清空示例里未保存的输入。</p>
    {checks.length > 0 && <details className="evidence">
      <summary>查看验收检查项</summary>
      <ul>{checks.map((check) => <li key={check}>{check}</li>)}</ul>
    </details>}
  </section>;
}

export function Examples({ api, selectedId, signedIn }) {
  const [examples, setExamples] = useState(null);
  const [problem, setProblem] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef(null);
  const active = examples?.find(({ id }) => id === selectedId) ?? examples?.[0];
  const exitUrl = signedIn ? '#workbench' : '#invite-code';

  useLayoutEffect(() => { heading.current?.focus(); }, [active?.id]);

  useEffect(() => {
    let disposed = false;
    api('/examples').then((response) => {
      if (disposed) return;
      setExamples(response.examples.flatMap((example) => {
        const url = isolatedPreviewUrl(example.url);
        return url ? [{ ...example, url }] : [];
      }));
    }).catch(() => {
      if (!disposed) setProblem(true);
    });
    return () => { disposed = true; };
  }, [api, attempt]);

  return <div className="app" id="examples">
    <WorkbenchMasthead status="公开案例">
      <a className="secondary examples-link" href={exitUrl}>{signedIn ? '返回工作台' : '返回登录'}</a>
    </WorkbenchMasthead>
    <aside className="sidebar">
      <div className="sidebar-heading"><h2>项目</h2></div>
      {examples?.length > 0 && <nav aria-label="示例项目列表">
        {examples.map(({ id, title }) => <button key={id} type="button" aria-current={id === active.id ? 'page' : undefined}
          onClick={() => { window.location.hash = '#examples/' + id; }}>{title}</button>)}
      </nav>}
    </aside>
    <main className="workbench" aria-label="公开案例">
      {problem ? <section className="empty" aria-label="读取案例失败">
        <p role="status">暂时无法读取案例。</p>
        <button type="button" onClick={() => { setProblem(false); setAttempt((current) => current + 1); }}>重新加载案例</button>
      </section> : !examples ? <p role="status">正在读取案例…</p> : !active ? <p role="status">暂无可体验的案例。</p> : <>
        <ProjectTitle title={active.title} headingRef={heading} />
        <div className="panes">
          <section className="conversation" aria-label="需求和进度">
            <h3 className="panel-title">需求与生成</h3>
            {active.description && <p className="example-description">{active.description}</p>}
            <div className="composer">
              {active.request && <>
                <label htmlFor="example-request">应用需求</label>
                <textarea id="example-request" readOnly value={active.request} />
              </>}
              <div className="form-actions">
                <a className="example-generate examples-link" href={exitUrl}>{signedIn ? '去工作台' : '去登录'}</a>
              </div>
            </div>
          </section>
          <div className="workbench-result"><ExamplePreview key={active.id} example={active} /></div>
        </div>
      </>}
    </main>
  </div>;
}

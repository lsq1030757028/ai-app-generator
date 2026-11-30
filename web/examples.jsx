import React, { useEffect, useRef, useState } from 'react';
import { defaultFrameSandbox } from '../server/runner/preview-policy.mjs';

function isolatedPreviewUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin !== window.location.origin &&
      !url.username && !url.password && /^\/p\/[A-Za-z0-9_-]{43}\/index\.html$/u.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

export function Examples({ api, signedIn }) {
  const [examples, setExamples] = useState(null);
  const [selected, setSelected] = useState(null);
  const [problem, setProblem] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef(null);

  useEffect(() => {
    heading.current?.focus();
  }, []);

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

  const active = examples?.find(({ id }) => id === selected) ?? examples?.[0];
  return <main className="examples-page" id="examples" aria-labelledby="examples-title">
    <header className="examples-header">
      <div className="mark" aria-hidden="true">✦</div>
      <div>
        <h1 id="examples-title" ref={heading} tabIndex={-1}>体验案例</h1>
        <p>无需配置 API Key，打开案例即可操作。</p>
      </div>
      <a className="secondary examples-link" href="#workbench">{signedIn ? '返回工作台' : '返回登录'}</a>
    </header>
    {problem ? <div className="start-card examples-feedback" role="status">
      <p>暂时无法读取案例。请稍后重试。</p>
      <button type="button" onClick={() => { setProblem(false); setAttempt((current) => current + 1); }}>重新加载案例</button>
    </div> : !examples ? <p className="examples-status" role="status">正在读取案例…</p> : !active ?
      <p className="examples-status" role="status">暂无可体验的案例。</p> : <div className="examples-layout">
        <nav className="examples-list" aria-label="案例列表">
          {examples.map(({ id, title }) => <button key={id} type="button" className="secondary"
            aria-pressed={id === active.id} onClick={() => setSelected(id)}>{title}</button>)}
        </nav>
        <section className="examples-preview start-card" aria-labelledby="active-example-title">
          <h2 id="active-example-title">{active.title}</h2>
          <p>{active.description}</p>
          <iframe key={active.id} src={active.url} title={active.title + '案例预览'}
            sandbox={defaultFrameSandbox} referrerPolicy="no-referrer" />
        </section>
      </div>}
  </main>;
}

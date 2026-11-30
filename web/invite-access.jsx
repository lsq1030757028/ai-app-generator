import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Examples, readExampleRoute } from './examples.jsx';

export function InviteAccess({ api, renderWorkspace }) {
  const [access, setAccess] = useState(null);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [exampleRoute, setExampleRoute] = useState(() => readExampleRoute(window.location.hash));
  const showExamples = exampleRoute !== null;
  const signedIn = Boolean(access && (!access.required || access.workspace));
  const returnFocus = useRef(null);

  async function load() {
    setChecking(true);
    setNotice('');
    try { setAccess(await api('/access')); }
    catch { setNotice('暂时无法连接工作台，请重试。'); }
    finally { setChecking(false); }
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    function navigate(event) {
      const route = readExampleRoute(window.location.hash);
      if (route) returnFocus.current = null;
      else if (readExampleRoute(new URL(event.oldURL).hash)) {
        returnFocus.current = window.location.hash === '#invite-code' ? '#invite-code' : '[data-examples-entry]';
      }
      setExampleRoute(route);
    }
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  useLayoutEffect(() => {
    if (showExamples || !returnFocus.current) return;
    const target = document.querySelector(returnFocus.current);
    if (target) {
      target.focus();
      returnFocus.current = null;
    }
  }, [showExamples, checking, signedIn]);

  async function login(event) {
    event.preventDefault();
    const field = event.currentTarget.elements.code;
    const code = field.value.trim();
    if (busy || !code) return;
    setBusy(true);
    setNotice('');
    field.value = '';
    try {
      await api('/access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      if (window.location.hash === '#invite-code') window.history.replaceState(null, '', '#workbench');
      window.location.reload();
    } catch (error) {
      setNotice(error.status === 401 ? '邀请码无效，请核对后重试。'
        : error.status === 429 ? '尝试次数过多，请稍后再试。' : '暂时无法登录，请重试。');
      field.focus();
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setNotice('');
    try {
      await api('/access', { method: 'DELETE' });
      window.location.reload();
    } catch {
      setNotice('退出未完成，请重试。');
      setBusy(false);
    }
  }

  return <>
    <div id="workbench" hidden={showExamples}>
      {signedIn ? renderWorkspace(access.workspace, access.required && { logout, busy, notice }) : <main className="invite-page">
        <section className="start-card invite-card" aria-labelledby="invite-title">
          <div className="mark" aria-hidden="true">✦</div>
          <h1 id="invite-title">AI 应用生成器</h1>
          {checking ? <p role="status">正在连接工作台…</p> : access ? <form onSubmit={login}>
            <label htmlFor="invite-code">邀请码</label>
            <input id="invite-code" name="code" type="password" autoComplete="off" autoFocus={!showExamples} required maxLength={128} aria-describedby={notice ? 'invite-notice' : undefined} />
            <button type="submit" disabled={busy}>{busy ? '正在登录…' : '进入工作台'}</button>
          </form> : <button type="button" onClick={load}>重新连接</button>}
          {notice && <p id="invite-notice" className="error" role="alert">{notice}</p>}
          <div className="invite-examples">
            <a className="secondary examples-link" href="#examples" data-examples-entry>体验案例</a>
            <p>无需登录或配置 API Key</p>
          </div>
        </section>
      </main>}
    </div>
    {showExamples && <Examples api={api} signedIn={signedIn} selectedId={exampleRoute.id} />}
  </>;
}

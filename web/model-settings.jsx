import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';

const settingsPath = '/model-settings';
const keyPath = (id) => `${settingsPath}/keys/${encodeURIComponent(id)}`;
const optionValue = (credentialId, model) => JSON.stringify([credentialId, model]);
const checkTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

const statusLabels = {
  unchecked: '待检测',
  checking: '正在检测',
  ready: '连通',
  invalid: 'Key 已失效或无权限',
  limited: '暂时受限',
  unreachable: '连接失败',
};

const operationErrors = {
  read: '暂时无法读取模型设置。请重试。',
  save: '暂时无法确认是否保存成功。请先刷新列表，再决定是否重新添加。',
  check: '暂时无法核对检测结果。请刷新状态或重新检测。',
  remove: '暂时无法移除该 Key。请刷新列表后重试。',
  select: '暂时无法确认是否已切换模型。请刷新设置后重试。',
};

function modelGroups(settings) {
  return [
    ...settings.keys.filter(({ status, models }) => status === 'ready' && models.length)
      .map(({ id, label, models }) => ({ id, label, models })),
    ...(settings.environmentModels.length ? [{ id: null, label: '本机环境', models: settings.environmentModels }] : []),
  ];
}

function KeyRow({ item, current, pending, onCheck, onRemove }) {
  const checking = pending === `check:${item.id}` || item.status === 'checking';
  const status = checking ? 'checking' : item.status;
  const date = item.checkedAt === null ? null : new Date(item.checkedAt);
  return <li className="model-key" aria-label={item.label}>
    <div>
      <div className="model-key-title">
        <strong>{item.label}</strong>
        <span className="model-key-status" data-state={status}>{statusLabels[status] ?? '状态未知'}</span>
        {current && <span className="model-key-current">当前默认来源</span>}
      </div>
      {item.status === 'ready' && <small>可选模型 {item.models.length} 个</small>}
      {date && Number.isFinite(date.valueOf()) && <small>检测于 <time dateTime={date.toISOString()}>{checkTime.format(date)}</time></small>}
    </div>
    <div className="model-key-actions">
      <button type="button" className="secondary" disabled={Boolean(pending)}
        aria-label={`${item.status === 'unchecked' ? '检测' : '重新检测'} ${item.label} 的连接`}
        onClick={() => onCheck(item.id)}>
        {pending === `check:${item.id}` ? '正在检测…' : item.status === 'unchecked' ? '检测连接' : '重新检测'}
      </button>
      <button type="button" className="model-text-button" disabled={Boolean(pending)}
        aria-label={`移除 ${item.label}`} onClick={() => onRemove(item)}>移除</button>
    </div>
  </li>;
}

export function ModelSettings({ workspaceEpoch, api, onProjectReadiness, ref }) {
  const dialog = useRef(null);
  const trigger = useRef(null);
  const secret = useRef(null);
  const inFlight = useRef(false);
  const [settings, setSettings] = useState(null);
  const [choice, setChoice] = useState(null);
  const [pending, setPending] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [removeCandidate, setRemoveCandidate] = useState(null);

  async function act(kind, path, { method = 'GET', body, id, success, resetChoice = true } = {}) {
    if (!workspaceEpoch || inFlight.current) return false;
    inFlight.current = true;
    setPending(id ? `${kind}:${id}` : kind);
    setFeedback(null);
    try {
      const next = await api(path, {
        method,
        headers: { 'X-Workspace-Epoch': workspaceEpoch, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      setSettings(next);
      onProjectReadiness?.(next.canCreateProject === true);
      if (resetChoice) setChoice(null);
      if (success) setFeedback({ text: success(next) });
      return true;
    } catch (error) {
      if (error.status === 412) {
        onProjectReadiness?.(null);
        setSettings(null);
        setChoice(null);
        setFeedback({ error: true, text: '工作台会话已变化。请重新加载页面后打开模型设置。' });
      } else {
        if (kind === 'read') onProjectReadiness?.(null);
        setFeedback({ error: true, text: operationErrors[kind] });
      }
      return false;
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }

  const load = () => act('read', settingsPath);

  function openSettings() {
    dialog.current.showModal();
    if (!inFlight.current) void load();
  }

  useImperativeHandle(ref, () => ({ open: openSettings }));
  useEffect(() => {
    if (workspaceEpoch && onProjectReadiness) void load();
  }, [workspaceEpoch, onProjectReadiness]);

  function closeSettings() {
    if (secret.current) secret.current.value = '';
    setChoice(null);
    setRemoveCandidate(null);
    trigger.current?.focus();
  }

  async function saveKey(event) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    const label = form.elements.label.value.trim();
    const key = form.elements.key.value.trim();
    form.elements.key.value = '';
    if (!label || !/^[\x21-\x7e]{8,256}$/.test(key)) {
      setFeedback({ error: true, text: '请输入 Key 名称及 8–256 个不含空白的 Key 字符。' });
      secret.current?.focus();
      return;
    }
    const saved = await act('save', `${settingsPath}/keys`, {
      method: 'POST', body: { label, key }, resetChoice: false,
      success: () => 'Key 已保存。检测连接后即可选择可用模型。',
    });
    if (saved) form.reset();
  }

  function checkKey(id) {
    void act('check', `${keyPath(id)}/check`, {
      method: 'POST', id, resetChoice: false,
      success: (next) => {
        const key = next.keys.find((item) => item.id === id);
        if (!key) return 'Key 已被移除。';
        if (key.status === 'ready') return key.models.length ? '检测通过，可选择可用模型。' : 'Key 已连通，当前未返回可用模型。';
        if (key.status === 'invalid') return '该 Key 无法使用。请检查权限，或添加有效 Key。';
        if (key.status === 'limited') return '模型服务暂时受限，可以稍后重新检测。';
        if (key.status === 'checking') return '模型服务仍在检测，可刷新列表查看结果。';
        return '尚未确认连通。请稍后重新检测。';
      },
    });
  }

  async function removeKey() {
    if (!removeCandidate) return;
    const removed = await act('remove', keyPath(removeCandidate.id), {
      method: 'DELETE', id: removeCandidate.id, success: () => 'Key 已移除。',
    });
    if (removed) setRemoveCandidate(null);
  }

  const groups = settings ? modelGroups(settings) : [];
  const selection = settings?.selection;
  const selectedValue = selection ? optionValue(selection.credentialId, selection.model) : '';
  const options = new Set(groups.flatMap(({ id, models }) => models.map(({ id: model }) => optionValue(id, model))));
  const value = options.has(choice) ? choice : options.has(selectedValue) ? selectedValue : '';
  const currentAvailable = Boolean(selection && options.has(selectedValue));
  const currentGroup = groups.find(({ id }) => id === selection?.credentialId);
  const currentName = currentGroup?.models.find(({ id }) => id === selection?.model)?.name || selection?.model;
  const currentSource = selection?.credentialId === null ? '本机环境' : settings?.keys.find(({ id }) => id === selection?.credentialId)?.label;

  function selectModel(event) {
    event.preventDefault();
    if (!value || value === selectedValue) return;
    const [credentialId, model] = JSON.parse(value);
    void act('select', `${settingsPath}/selection`, {
      method: 'PUT', body: { credentialId, model }, success: () => '默认模型已更新。从下一项新任务开始使用。',
    });
  }

  return <>
    <button type="button" ref={trigger} className="secondary model-settings-trigger" onClick={openSettings}
      disabled={!workspaceEpoch} aria-haspopup="dialog">模型设置</button>
    <dialog ref={dialog} className="model-settings" aria-labelledby="model-settings-title" onClose={closeSettings}>
      <div className="model-settings-heading">
        <h2 id="model-settings-title">模型设置</h2>
        <button type="button" className="secondary" autoFocus onClick={() => dialog.current.close()}>关闭</button>
      </div>
      <div className="model-settings-body">
        {pending === 'read' && <p role="status">正在读取模型设置…</p>}
        {feedback && <p className={feedback.error ? 'error' : 'model-feedback'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
        {!settings && !pending && <button type="button" onClick={() => void load()}>重试读取</button>}
        {settings && <>
          <section aria-labelledby="model-default-title">
            <div className="model-section-heading">
              <h3 id="model-default-title">新任务模型</h3>
              <button type="button" className="model-text-button" disabled={Boolean(pending)} onClick={() => void load()}>刷新设置</button>
            </div>
            {selection ? <p>当前默认为 <strong>{currentName}</strong>{currentSource && `（${currentSource}）`}。
              {!currentAvailable && (onProjectReadiness && settings.canCreateProject
                ? ' 当前工作台仍有支持此模型的可用 Key。'
                : ' 当前默认项不可用，请重新检测 Key 或选择可用模型。')}
            </p> : <p>尚未设置默认模型。{options.size ? '可从下方选择。' : '请先添加并检测 Key。'}</p>}
            <form className="model-select-form" onSubmit={selectModel}>
              <label>可用模型
                <select value={value} onChange={(event) => setChoice(event.target.value)} disabled={!options.size || Boolean(pending)}>
                  <option value="" disabled>{options.size ? '选择模型' : '暂无可选模型'}</option>
                  {groups.map(({ id, label, models }) => <optgroup key={id ?? 'environment'} label={label}>
                    {models.map(({ id: model, name }) => <option key={model} value={optionValue(id, model)}>{name || model}</option>)}
                  </optgroup>)}
                </select>
              </label>
              <button type="submit" disabled={!value || value === selectedValue || Boolean(pending)}>
                {pending === 'select' ? '正在切换…' : '设为默认'}
              </button>
            </form>
          </section>
          <section aria-labelledby="model-key-title">
            <div className="model-section-heading"><h3 id="model-key-title">DeepSeek Key 池</h3></div>
            {settings.keys.length ? <ul className="model-keys">
              {settings.keys.map((item) => <KeyRow key={item.id} item={item} current={selection?.credentialId === item.id} pending={pending}
                onCheck={checkKey} onRemove={(key) => { setFeedback(null); setRemoveCandidate(key); }} />)}
            </ul> : <p>还没有保存的 Key。</p>}
            {removeCandidate && <div className="model-remove" aria-labelledby="model-remove-title">
              <p id="model-remove-title">移除「{removeCandidate.label}」？移除后将无法用此 Key 发起新任务。</p>
              <button type="button" className="secondary" disabled={Boolean(pending)} onClick={() => setRemoveCandidate(null)}>取消</button>
              <button type="button" disabled={Boolean(pending)} onClick={() => void removeKey()}>{pending?.startsWith('remove:') ? '正在移除…' : '确认移除'}</button>
            </div>}
            <form className="model-key-form" onSubmit={saveKey}>
              <label>Key 名称<input name="label" type="text" required maxLength={64} disabled={pending === 'save'} placeholder="例如：个人 DeepSeek" /></label>
              <label>API Key<input ref={secret} name="key" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
                required minLength={8} maxLength={256} disabled={pending === 'save'} placeholder="输入后仅保存在服务端" /></label>
              <button type="submit" disabled={Boolean(pending)}>{pending === 'save' ? '正在保存…' : '保存 Key'}</button>
            </form>
          </section>
        </>}
      </div>
    </dialog>
  </>;
}

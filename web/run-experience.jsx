import React, { useId, useRef, useState } from 'react';

const phases = [
  ['requirements', '梳理需求', '正在梳理需求'],
  ['generation', '生成应用', '正在生成应用'],
  ['build', '构建', '正在构建应用'],
  ['verification', '检查交互', '正在检查交互'],
  ['delivery', '交付', '正在核对交付版本'],
];
const legacyProgress = {
  'run.started': { phase: 'requirements', state: 'started' },
  'requirements.accepted': { phase: 'requirements', state: 'completed' },
  'generation.routed': { phase: 'generation', state: 'started' },
  'workspace.changed': { phase: 'generation', state: 'started' },
  'workspace.rejected': { phase: 'generation', state: 'repairing' },
  'build.completed': { phase: 'build', state: 'completed' },
  'build.failed': { phase: 'build', state: 'repairing' },
  'version.committed': { phase: 'delivery', state: 'completed' },
};

export function runProgressLabel({ phase, state } = {}) {
  if (state === 'continuing') return '正在接续任务';
  if (state === 'repairing') return '正在修正并复验';
  const phaseLabel = phases.find(([key]) => key === phase);
  if (!phaseLabel) return null;
  return state === 'completed' ? `已完成：${phaseLabel[1]}` : phaseLabel[2];
}

function latestProgress(run) {
  const events = run?.events ?? [];
  let recovering = false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const { kind, payload } = events[index];
    if (kind === 'run.recovered') {
      recovering = true;
      continue;
    }
    if (kind === 'run.started') {
      const preceding = events.slice(0, index).findLast(({ kind: previous }) => previous === 'run.progress' ||
        previous === 'clarification.received' || previous === 'run.started');
      if (preceding?.kind === 'run.progress' && preceding.payload?.state === 'continuing') return preceding.payload;
    }
    if (recovering && ['clarification.requested', 'clarification.received', 'specification.confirmed'].includes(kind)) break;
    let observed = legacyProgress[kind];
    if (kind === 'run.progress' && runProgressLabel(payload)) observed = payload;
    if (kind === 'verification.completed') observed = { phase: 'verification', state: payload?.status === 'verified' ? 'completed' : 'repairing' };
    if (observed) return recovering ? { phase: observed.phase, state: 'continuing' } : observed;
  }
  return { phase: 'requirements', state: recovering ? 'continuing' : 'started' };
}

const indicators = {
  queued: ['…', '排队等待'], waiting: ['?', '等你回答'], repairing: ['↻', '正在返工'], continuing: ['↻', '接续任务'],
  unknown: ['?', '连接待核对'], failed: ['!', '这次未完成'], cancelled: ['×', '运行已取消'], paused: ['Ⅱ', '任务已暂停'],
  done: ['✓', '已完成'],
};

export function runPaused(run) {
  if (run?.status === 'paused') return true;
  if (run?.status !== 'queued') return false;
  return run.events?.findLast(({ kind }) => ['run.paused', 'run.recovered', 'run.started'].includes(kind))?.kind === 'run.paused';
}

function stageMode({ status, progress, connection, delivered, checkingDelivery, current, paused }) {
  if (connection) return 'unknown';
  if (delivered) return 'done';
  if (checkingDelivery) return 'active';
  if (paused) return 'paused';
  if (status === 'waiting_for_user') return 'waiting';
  if (['failed', 'cancelled', 'paused'].includes(status)) return status;
  if (status === 'queued') return progress.state === 'continuing' ? 'continuing' : 'queued';
  if (status === 'running' && progress.state !== 'completed') return progress.state === 'started' ? 'active' : progress.state;
  if (['running', 'succeeded'].includes(status) && progress.state === 'completed' && current < phases.length - 1) return 'done';
  return 'upcoming';
}

export function RunProgress({ run, connection, delivered }) {
  const status = run?.status;
  const progress = latestProgress(run);
  const checkingDelivery = status === 'succeeded' && run?.events?.some(({ kind }) => kind === 'version.committed') && !delivered;
  const current = checkingDelivery ? phases.length - 1 : Math.max(0, phases.findIndex(([key]) => key === progress.phase));
  const mode = stageMode({ status, progress, connection, delivered, checkingDelivery, current, paused: runPaused(run) });
  const running = !connection && (status === 'running' || checkingDelivery) && ['active', 'repairing', 'continuing'].includes(mode);
  const activeLabel = checkingDelivery ? phases.at(-1)[2] : runProgressLabel(progress);
  return <ol className="run-phase-rail" aria-label="生成阶段" data-progress-mode={mode}>
    {phases.map(([key, label], index) => {
      const active = index === current && Boolean(status) && !delivered;
      const marker = delivered || (Boolean(status) && index < current) ? 'done' : active ? mode : 'upcoming';
      const indicator = indicators[marker];
      return <li key={key} data-phase={key} data-phase-state={marker} aria-current={active ? 'step' : undefined}>
        <span className="run-phase-marker" {...(active && running ? { role: 'progressbar', 'aria-label': activeLabel } : { 'aria-hidden': true })}>
          {indicator?.[0]}
        </span>
        <span>{label}</span>
        {indicator && <span className="sr-only">，{indicator[1]}</span>}
      </li>;
    })}
  </ol>;
}

export function ComposerField({ fieldKey, suggestion, onChange, value, ...field }) {
  const [dismissed, setDismissed] = useState(null);
  const composing = useRef(false);
  const describedBy = useId();
  const show = Boolean(suggestion) && !value && !field.readOnly && dismissed !== fieldKey;

  function handleKey(event) {
    if (!show || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(fieldKey);
    }
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      setDismissed(fieldKey);
      onChange(suggestion);
    }
  }

  return <div className={`composer-field${show ? ' has-suggestion' : ''}`}>
    <textarea {...field} value={value} placeholder={show ? undefined : field.placeholder}
      aria-describedby={[field['aria-describedby'], show && describedBy].filter(Boolean).join(' ')}
      onChange={(event) => { if (show && event.target.value) setDismissed(fieldKey); onChange(event.target.value); }}
      onKeyDown={handleKey} onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }} onBlur={() => { composing.current = false; }} />
    {show && <div className="composer-suggestion" id={describedBy}>
      <span>{suggestion}</span><span className="suggestion-shortcut"><kbd>Tab</kbd> 填入</span>
    </div>}
  </div>;
}

const evidenceLabels = { user: '你的要求', capability: '平台能力', judgment: '专业建议' };

export function SpecDraft({ proposal, values, onEdit, onConfirm, onAdjust, readOnly }) {
  const heading = useId();
  const [checked, setChecked] = useState(false);
  const goal = values.goal.trim();
  const trimmedFeatures = values.features.split('\n').map((line) => line.trim()).filter(Boolean);
  const assumptions = values.assumptions.split('\n').map((line) => line.trim()).filter(Boolean);
  const answer = JSON.stringify({ kind: 'confirm-spec-draft', goal, features: trimmedFeatures, assumptions });
  const tooLong = answer.length > 3000;
  const fields = [
    { key: 'goal', label: '目标', error: !goal ? '请补充方案目标。' : goal.length > 250 ? '目标最多 250 字。' : '' },
    { key: 'features', label: '主要功能', rows: 4, error: !trimmedFeatures.length ? '请保留至少一项功能。'
      : trimmedFeatures.length > 6 || trimmedFeatures.some((feature) => feature.length > 200) ? '可保留 1–6 项功能，每项最多 200 字。' : '' },
    { key: 'assumptions', label: '默认假设', rows: 3, error: assumptions.length > 5 || assumptions.some((item) => item.length > 160)
      ? '可保留 5 项假设，每项最多 160 字。' : '' },
  ];
  function confirm(event) {
    event.preventDefault();
    if (readOnly) return;
    setChecked(true);
    const firstError = fields.find(({ error }) => error);
    if (firstError) event.currentTarget.elements[firstError.key].focus();
    else if (!tooLong) onConfirm(answer);
  }
  return <section className="preview spec-draft" aria-labelledby={heading}>
    <div className="preview-bar"><h3 id={heading}>规格草案</h3></div>
    <form onSubmit={confirm} noValidate>
      {fields.map(({ key, label, error, rows }) => {
        const Field = rows ? 'textarea' : 'input';
        const invalid = checked && Boolean(error);
        const errorId = `${heading}-${key}-error`;
        return <div className="spec-draft-field" key={key}>
          <label htmlFor={`${heading}-${key}`}>{label}</label>
          <Field id={`${heading}-${key}`} name={key} rows={rows} value={values[key]} readOnly={readOnly} required={key !== 'assumptions'}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} onChange={(event) => onEdit(key, event.target.value)} />
          {invalid && <p id={errorId} className="error" role="alert">{error}</p>}
        </div>;
      })}
      {proposal.evidence?.length > 0 && <details open className="spec-draft-evidence">
        <summary>采用依据</summary>
        <ul>{proposal.evidence.map(({ statement, source }, index) => <li key={index}><strong>{evidenceLabels[source] ?? '依据'}</strong> {statement}</li>)}</ul>
      </details>}
      {tooLong && <p className="error" role="alert">方案内容过长，请精简后确认。</p>}
      {!readOnly && <div className="form-actions">
        <button type="submit">按此方案生成</button>
        <button type="button" className="secondary" onClick={onAdjust}>让 AI 调整方案</button>
      </div>}
    </form>
  </section>;
}

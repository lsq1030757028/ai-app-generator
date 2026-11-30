import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { approvePptxDownload, defaultFrameSandbox } from '../server/runner/preview-policy.mjs';
import { ModelSettings } from './model-settings.jsx';
import { InviteAccess } from './invite-access.jsx';
import { ComposerField, RunProgress, SpecDraft, runPaused, runProgressLabel } from './run-experience.jsx';
import './style.css';

const selectedProjectKey = 'creation-workspace-project';
const apiPrefix = document.querySelector('meta[name="appgen-api-prefix"]')?.content === '/appgen-api' ? '/appgen-api' : '/api';
let storageScope = '';
const scoped = (name) => storageScope + name;
const createRequestKey = 'creation-workspace-pending-project';
const createDraftNameKey = 'creation-workspace-project-name';
const projectTitlesKey = 'creation-workspace-project-titles';
const projectDraftPrefix = 'creation-workspace-draft:';
const projectDraftKey = (id) => `${projectDraftPrefix}${id}`;
const instructionBaseKey = 'instruction:base';
const instructionRunKey = 'instruction:accepted-run';
const proposalFieldLabels = { goal: '目标', features: '主要功能', assumptions: '默认假设' };
const busy = (run) => ['queued', 'running', 'waiting_for_user'].includes(run?.status);
const statusLabels = { queued: '等待执行', running: '生成中', waiting_for_user: '需要你的回答', succeeded: '运行已结束', failed: '本次运行未完成', cancelled: '本次运行已取消', paused: '任务已暂停' };
const eventLabels = {
  'run.queued': '已加入队列', 'run.started': 'Agent 开始处理', 'run.recovered': '已从检查点恢复',
  'run.paused': '已保留进展，等待接续',
  'requirements.accepted': '验收条件已确定', 'workspace.changed': '工作区已更新',
  'requirements.arithmetic_reviewed': '已核对数值规则与结果格式',
  'requirements.rejected': 'Agent 正在校准验收条件',
  'requirements.adjustment_required': '有一项需求需要调整',
  'workspace.rejected': '正在修正应用',
  'specification.rejected': '正在调整方案',
  'specification.constrained': '已说明方案取舍',
  'generation.conversion_requested': '需要确认生成方式',
  'generation.routed': '已选择生成方式',
  'build.completed': '应用构建成功', 'build.failed': '应用构建未通过',
  'verification.completed': '交互验证完成', 'version.committed': '已提交可用版本',
  'clarification.requested': '需要进一步确认', 'clarification.received': '已收到答复',
  'specification.confirmed': '规格已确认',
  'project.inspected': '项目查询结果', 'project.lifecycle': '项目状态已更新',
  'run.failed': '本次运行未完成', 'run.cancelled': '已取消运行',
};

function readLocal(key, fallback = null) {
  try { return JSON.parse(localStorage.getItem(scoped(key))) ?? fallback; }
  catch { return fallback; }
}

function remember(key, value) {
  try { localStorage.setItem(scoped(key), JSON.stringify(value)); return true; }
  catch { return false; }
}

function lockRequestSlot(key, update) {
  return navigator.locks?.request(`creation-workspace:${scoped(key)}`, update).catch(() => false) ?? Promise.resolve(false);
}

function previousCreationName() {
  try { return sessionStorage.getItem(scoped(createDraftNameKey)) ?? readLocal(createRequestKey)?.draftTitle ?? ''; }
  catch { return readLocal(createRequestKey)?.draftTitle ?? ''; }
}

function viewedVersion(stash, next) {
  try {
    const key = scoped(`${stash}:viewed-version`);
    if (next === undefined) return sessionStorage.getItem(key);
    if (next === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, next);
  } catch { return null; }
}

function previousSelection() {
  try {
    const raw = localStorage.getItem(scoped(selectedProjectKey));
    return typeof raw === 'string' && !raw.startsWith('"') ? raw : readLocal(selectedProjectKey);
  } catch { return null; }
}

async function api(path, options) {
  const response = await fetch(`${apiPrefix}${path}`, { ...options, signal: AbortSignal.timeout(10000) });
  const result = await response.json();
  if (!response.ok) {
    if (storageScope && response.status === 401 && path !== '/access') window.location.reload();
    const error = new Error(result.error ?? '请求失败');
    error.status = response.status;
    throw error;
  }
  return result;
}

const epochHeaders = (epoch) => ({ 'X-Workspace-Epoch': epoch });
const post = (path, body = {}, epoch) => api(path, { method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(epoch ? epochHeaders(epoch) : {}) }, body: JSON.stringify(body) });
const reconcile = (path, epoch) => api(path, { headers: epochHeaders(epoch) });
const uncertain = (error) => !error.status || error.status >= 500;

async function requestFingerprint(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function failurePayload(run) {
  return run?.failure ?? run?.events?.findLast(({ kind }) => kind === 'run.failed')?.payload;
}

const knownFailures = {
  runtime_unsupported: { title: '当前应用环境暂不支持这项需求' },
  verification_limit: { title: '调整这一项后可以继续' },
  model_incomplete: { title: '模型响应中断', detail: '本轮模型响应未正常完成。可以用保留的需求重试。' },
  model_request_failed: { title: '模型服务请求失败', detail: '可以在模型设置中检测连接后重试。' },
  resource_limit: { title: '本轮生成提前结束', detail: '工作台已保留需求和运行进展。' },
  timeout: { title: '本轮运行超时', detail: '工作台已保留需求和运行进展。' },
  build_failed: { title: '应用未能构建', detail: '生成了源码，但构建未通过。' },
  verification_failed: { title: '应用未通过检查' },
  source_unverified: { title: '本轮未确认可用版本' },
  requirements_analysis_failed: { title: '需求核对未完成', detail: '已保留原需求，可以重新运行。' },
  specification_draft_failed: { title: '规格草案未生成', detail: '已保留原需求，可以重新请求方案。' },
  acceptance_plan_invalid: { title: '验收条件未通过校验', detail: '已保留需求，可以重试并重新生成验收条件。' },
  acceptance_plan_missing: { title: '验收计划未生成', detail: '已保留需求，可以重新运行。' },
  acceptance_review_failed: { title: '验收规则复核未完成', detail: '已保留需求，可以重新运行。' },
  baseline_inspection_failed: { title: '所选版本未能完成核对', detail: '请打开所选版本后重试。' },
  inspection_failed: { title: '查询未取得结果', detail: '可以重新查询所选版本。' },
  model_credentials_unavailable: { title: '当前模型没有可用的 Key', detail: '请在模型设置中检测 Key 或选择可用模型。' },
  build_environment_unavailable: { title: '构建环境暂不可用', detail: '已保留需求，可以重新运行。' },
  specification_generation_failed: { title: '应用规格未生成' },
  checkpoint_invalid: { title: '无法还原本次任务进展' },
  conversion_not_approved: { title: '源码转换未确认' },
  change_not_approved: { title: '本次修改未确认' },
  project_archived: { title: '项目已归档', detail: '恢复项目后可以继续编辑。' },
  delivery_conflict: { title: '交付时版本状态发生变化', detail: '请核对当前版本后重试。' },
  delivery_failed: { title: '交付版本保存失败' },
  internal_error: { title: '本轮运行遇到内部异常', detail: '原需求和已有版本已保留。' },
};

function failureCode(run) {
  const adjustment = run?.events?.findLast(({ kind }) => kind === 'requirements.adjustment_required')?.payload;
  const code = failurePayload(run)?.code ??
    run?.events?.findLast(({ kind }) => kind === 'run.execution_stopped')?.payload.category ?? adjustment?.code;
  if (code) return code;
  if (adjustment?.category === 'unsupported') return 'runtime_unsupported';
  if (adjustment?.category === 'verification_limit') return 'verification_limit';
  const latestCheck = run?.events?.findLast(({ kind }) => ['build.completed', 'build.failed', 'verification.completed'].includes(kind));
  if (latestCheck?.kind === 'build.failed') return 'build_failed';
  if (latestCheck?.kind === 'verification.completed' && latestCheck.payload.status === 'check_failed') return 'verification_failed';
}

function failureTitle(run) {
  return knownFailures[failureCode(run)]?.title ?? '本次未能完成生成';
}

function ProjectStart({ create, check, close, initial, workspaceEpoch, pending, setPending, draftName, saveDraftName, clearCreatedName, createAllowed }) {
  const title = draftName || pending?.body.title || '';
  const [validation, setValidation] = useState('');
  const [draftSaveFailed, setDraftSaveFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const [canReplay, setCanReplay] = useState(false);
  const [checking, setChecking] = useState(false);
  const [receiptConflict, setReceiptConflict] = useState(false);
  const gate = useRef(false);
  const mounted = useRef(true);
  const field = useRef(null);
  const expired = pending && pending.epoch !== workspaceEpoch;
  const invalidTitle = Boolean(validation && !title.trim());

  useEffect(() => { if (!initial) field.current?.focus(); }, [initial]);
  useEffect(() => () => { mounted.current = false; }, []);

  function editTitle(value) {
    const saved = saveDraftName(value);
    setValidation('');
    setDraftSaveFailed(!saved);
  }

  function retainCreate(value, expected = pending) {
    return lockRequestSlot(createRequestKey, () => {
      if (!mounted.current && value !== null) return false;
      const saved = readLocal(createRequestKey);
      if (saved?.body?.requestId !== expected?.body.requestId) {
        if (mounted.current) setPending(saved?.body ? saved : null);
        return false;
      }
      if (!remember(createRequestKey, value)) return false;
      setPending(value);
      return true;
    });
  }

  async function submit(event, replay = false) {
    event?.preventDefault();
    if ((!createAllowed && !(replay && pending)) || gate.current || expired || (pending && !replay)) return;
    if (!title.trim()) {
      setValidation('请输入项目名称。');
      field.current?.focus();
      return;
    }
    const request = pending ?? { epoch: workspaceEpoch, body: { title: title.trim(), requestId: crypto.randomUUID() } };
    gate.current = true;
    setSending(true);
    setCanReplay(false);
    setValidation('');
    try {
      if (!await retainCreate(request)) {
        setValidation('暂时无法保存本次创建请求。名称仍在，请检查浏览器存储后再试。');
        return;
      }
      await create(request);
      if (await retainCreate(null, request)) clearCreatedName(request.body.title);
    }
    catch (error) {
      if (uncertain(error)) setValidation('尚未确认项目是否创建，请先核对本次请求。');
      else if (error.status === 412) setValidation('原工作台会话已失效。可以刷新并核对会话。');
      else if (error.status === 428 && replay) setValidation('已保留原请求。可以核对是否已创建，或配置模型后用同一请求重试。');
      else {
        const stored = await retainCreate(null, request);
        if (stored && !draftName) saveDraftName(request.body.title);
        setValidation(stored ? '项目创建失败。已保留名称，可以修改后再试。' : '项目创建失败。请核对原请求后再试。');
      }
    } finally { gate.current = false; setSending(false); }
  }

  async function checkRequest() {
    if (gate.current || expired) return;
    gate.current = true;
    setChecking(true);
    setCanReplay(false);
    try {
      if (await check(pending)) {
        if (await retainCreate(null)) clearCreatedName(pending.body.title);
      } else {
        setCanReplay(true);
        setValidation('暂未查到本次创建的回执。可以用原请求重试，即使原请求稍后到达，也只会创建一个项目。');
      }
    } catch (error) {
      if (error.createReceiptConflict) {
        setReceiptConflict(true);
        setValidation('回执对应另一个项目名称。原名称仍保留，可以继续编辑。');
      } else setValidation(error.status === 412 ? '原工作台会话已失效，请刷新。' : '暂时无法核对本次请求，名称仍保留。');
    }
    finally { gate.current = false; setChecking(false); }
  }

  return <section className="start-layout" aria-labelledby="start-title">
    <div className="start-intro">
      <h2 id="start-title">{initial ? <>把想法做成<br /><em>可以使用的应用</em></> : '创建新项目'}</h2>
      <p>描述你想做什么，在浏览器里试用生成结果。</p>
    </div>
    <div className="start-card">
    <p>先给项目起个名字，下一步描述你想做的应用。</p>
    <form className="new-project" onSubmit={submit} noValidate>
      <label htmlFor="project-title">项目名称（必填）</label>
      <input id="project-title" ref={field} maxLength={100} required placeholder="例如：家庭记账本" aria-describedby={`project-title-help${invalidTitle ? ' project-title-error' : ''}${draftSaveFailed ? ' project-title-save-error' : ''}`} aria-invalid={invalidTitle || undefined} value={title} onChange={(event) => editTitle(event.target.value)} readOnly={sending || Boolean(pending)} />
      <small id="project-title-help">最多 100 字。创建项目后可继续输入需求。</small>
      {draftSaveFailed && !pending && <p id="project-title-save-error" className="error" role="status">项目名称尚未保存，刷新前请先复制。</p>}
      {validation && <p id="project-title-error" className="error" role="alert">{validation}</p>}
      {expired && <p role="status">原请求属于已失效的本机会话。名称仍在，可在新会话中继续编辑。</p>}
      {pending && !sending && !expired && !validation && <p role="status">尚未确认上次创建结果，可先核对。</p>}
      {pending && draftName && draftName.trim() !== pending.body.title && <p>待核对的项目名称：{pending.body.title}。当前输入保留在此标签页。</p>}
      <div className="form-actions">
        {expired || receiptConflict ? <button type="button" onClick={async () => {
          if (!await retainCreate(null)) return;
          if (!draftName) saveDraftName(pending.body.title);
          setReceiptConflict(false);
          setValidation('');
        }}>{expired ? '在当前会话编辑名称' : '继续编辑项目名称'}</button>
          : pending && !sending ? <button type="button" onClick={checkRequest} disabled={checking}>{checking ? '正在核对请求' : '核对创建请求'}</button>
          : <button type="submit" disabled={sending || !createAllowed}>{sending ? '正在创建项目' : '创建项目，下一步描述应用'}</button>}
        {canReplay && !expired && <button type="button" onClick={() => submit(null, true)}>用原请求重试创建</button>}
        {close && <button className="secondary" type="button" onClick={close} disabled={sending || checking}>返回项目</button>}
      </div>
    </form>
    </div>
    <aside className="delivery-overview" aria-label="项目交付内容">
      <h3>一个项目，三份交付</h3>
      <ul>
        <li><span className="delivery-icon delivery-preview" aria-hidden="true">▣</span><div><strong>应用预览</strong><small>直接试用每个保存的版本</small></div></li>
        <li><span className="delivery-icon delivery-source" aria-hidden="true">&lt;/&gt;</span><div><strong>版本源码</strong><small>按版本下载，回到项目可继续修改</small></div></li>
        <li><span className="delivery-icon delivery-checks" aria-hidden="true">✓</span><div><strong>验收结果</strong><small>查看对应版本执行过的检查</small></div></li>
      </ul>
    </aside>
  </section>;
}

function RunStatus({ run, connection, pending, cancelCheck, project, check, onReuse, confirmedAt, committedVersion, versions, reviewingDraft }) {
  const status = run?.status;
  const lastStage = run?.events?.findLast(({ kind }) => eventLabels[kind]);
  const commitEvent = run?.events?.find(({ kind }) => kind === 'version.committed');
  const inspection = run?.events?.findLast(({ kind }) => kind === 'project.inspected')?.payload;
  const inspectedVersion = versions.find(({ id }) => id === inspection?.versionId);
  const recovery = status === 'failed' || status === 'cancelled';
  let title = statusLabels[status] ?? '下一步描述应用';
  if (status === 'failed') title = run.draft ? '已生成待验收草稿' : failureTitle(run);
  if (status === 'succeeded' && committedVersion) title = '已提交可用版本';
  if (status === 'succeeded' && !committedVersion) title = commitEvent ? '运行已完成，正在核对交付版本' : '本次运行已结束，未提交新版本';
  if (inspection) title = '查询结果';
  if (reviewingDraft) title = '规格草案待确认';
  const paused = runPaused(run);
  if (paused) title = '任务已暂停';
  if (connection) title = '运行状态待核对';
  const progress = run?.events?.findLast(({ kind }) => kind === 'run.progress')?.payload;
  const recentCheck = status === 'failed' && run?.events?.findLast(({ kind, payload }) =>
    kind === 'verification.completed' && (!run.draft || run.draft.artifactDigest === payload.artifactDigest))?.payload;
  const showRecentCheck = recentCheck?.status === 'check_failed' && Array.isArray(recentCheck.results) && recentCheck.results.length > 0;
  const adjustment = status === 'failed' && run?.events?.findLast(({ kind }) => kind === 'requirements.adjustment_required')?.payload;
  const missingCapabilities = status === 'failed' ? failurePayload(run)?.missingCapabilities ?? adjustment?.missingCapabilities : undefined;
  const failure = status === 'failed' ? knownFailures[failureCode(run)] : undefined;

  return <div className="run-card" data-run-status={paused ? 'paused' : status ?? 'idle'}>
    {run && <RunProgress run={run} delivered={Boolean(committedVersion)} connection={connection} />}
    <div role="status" aria-atomic="true">
      <h3>{title}</h3>
      {!connection && !paused && status === 'queued' && <p>{progress?.state === 'continuing' ? '已保存进展，等待接续。' : '已受理需求，等待 Agent 开始处理。'}</p>}
      {!connection && status === 'running' && <p>{runProgressLabel(progress) ?? `${eventLabels[lastStage?.kind] ?? 'Agent 正在处理需求'}。有新进展时会在这里更新。`}</p>}
      {status === 'waiting_for_user' && <p>{run.question}</p>}
      {committedVersion && <p>本次运行保存了版本 {committedVersion.label}。应用预览区会标明正在查看的版本。</p>}
      {inspection && <><p>{inspectedVersion && `版本 ${inspectedVersion.label}。`}{inspection.summary}</p>
        {inspectedVersion && !project.archived_at && <a href={`${apiPrefix}/versions/${inspectedVersion.id}/source`}>下载所查版本的源码</a>}</>}
      {showRecentCheck && <p>已通过 {recentCheck.results.filter(({ passed }) => passed).length}/{recentCheck.results.length} 项检查。可查看过程记录中的结果。</p>}
      {!connection && paused && <p>{status === 'queued' ? '任务进展已保留。服务恢复后会自动继续。' : '任务进展已保留。可以核对状态。'}</p>}
      {missingCapabilities?.length > 0 ? <ul aria-label="缺少的运行能力">
        {missingCapabilities.map(({ capability, detail, quote, limitation }) => <li key={JSON.stringify([capability, detail, quote])}>
          <strong>{detail}</strong> {limitation}
        </li>)}
      </ul> : adjustment?.summary && <p>{adjustment.summary}</p>}
      {failure?.detail && <p>{failure.detail}</p>}
      {recovery && <p>{run.draft ? (run.draft.canContinue ? '可以打开草稿，也可以继续修复。' : '可以打开草稿查看本次结果。') :
        `${project.head_version_id ? '上一可用版本仍可查看。' : '当前还没有可用版本。'} 原需求已保留，编辑后可以发起一次新运行。`}</p>}
      {!run && <p>描述应用要给谁使用、需要完成什么，以及必须遵守的规则。</p>}
    </div>
    {run && confirmedAt && <p className="saved-status">状态核对于 <time dateTime={confirmedAt.toISOString()}>{confirmedAt.toLocaleTimeString('zh-CN')}</time>。</p>}
    {recovery && run.instruction && <button className="secondary" type="button" disabled={Boolean(pending)} onClick={onReuse}>编辑保留的需求</button>}
    {(connection || pending || cancelCheck) && <div className="status-check">
      <p role="status">{pending ? '尚未确认本次操作的结果。需求仍保留，请先核对状态。' : cancelCheck ? '取消请求未受理，仍可核对该运行的状态。' : '运行进度尚待更新，可以核对当前状态。'}</p>
      <button type="button" className="secondary" onClick={check}>核对运行状态</button>
    </div>}
  </div>;
}

function BuiltDraft({ run, disabled, onContinue }) {
  const [ticket, setTicket] = useState(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const lastCheck = run.events.findLast(({ kind, payload }) => kind === 'verification.completed' &&
    payload.artifactDigest === run.draft.artifactDigest)?.payload;
  async function open() {
    setOpening(true);
    setError('');
    try { setTicket(await post(`/runs/${run.id}/draft-preview-ticket?artifactDigest=${run.draft.artifactDigest}`)); }
    catch { setError('暂时打不开草稿，请重试。'); }
    finally { setOpening(false); }
  }
  return <section className="preview" aria-labelledby="built-draft-heading">
    <div className="preview-bar"><h3 id="built-draft-heading">待验收草稿</h3></div>
    <p className="preview-version">{Array.isArray(lastCheck?.results)
      ? `已通过 ${lastCheck.results.filter(({ passed }) => passed).length}/${lastCheck.results.length} 项检查，尚待正式验收。`
      : '已构建可预览应用，尚未完成检查。'}</p>
    {ticket && <iframe key={ticket.url} title="待验收应用" src={ticket.url} sandbox={defaultFrameSandbox} referrerPolicy="no-referrer" />}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="preview-actions">
      <button type="button" className="secondary" disabled={opening} onClick={open}>
        {opening ? '正在打开…' : ticket ? '重新加载草稿' : '打开草稿预览'}
      </button>
      <a href={`${apiPrefix}/runs/${run.id}/draft-source?sourceDigest=${run.draft.sourceDigest}`}>下载草稿源码</a>
      {run.draft.canContinue && <button type="button" disabled={disabled} onClick={onContinue}>继续修复草稿</button>}
    </div>
  </section>;
}

function RunHistory({ run, label = '本次需求与过程记录' }) {
  if (!run?.instruction && !run?.events?.length) return null;
  return <details className="run-history"><summary>{label}</summary>
    {run.status === 'failed' && <p className="saved-status">运行编号 <code>{run.id}</code>{failureCode(run) && <> · 失败分类 <code>{failureCode(run)}</code></>}</p>}
    {run.instruction && <p className="instruction">{run.instruction}</p>}
    <ol className="timeline">{run.events?.map(({ seq, kind, payload }) => {
      const title = kind === 'run.failed' ? failureTitle(run)
        : (kind === 'run.progress' && runProgressLabel(payload)) || eventLabels[kind];
      if (!title) return null;
      const failedChecks = kind === 'verification.completed'
        ? (payload.results ?? []).filter(({ passed, title }) => !passed && title)
        : [];
      return <li key={seq}>
        <strong>{title}</strong>
        {payload.question && <p>{payload.question}</p>}
        {payload.goal && <p>{payload.goal}</p>}
        {payload.summary && <p>{payload.summary}</p>}
        {typeof payload.archived === 'boolean' && <p>{payload.archived ? '项目已归档' : '项目已恢复'}</p>}
        {payload.results && <p>{payload.results.filter((item) => item.passed).length}/{payload.results.length} 条检查通过</p>}
        {failedChecks.length > 0 && <ul aria-label="未通过的检查">
          {failedChecks.map(({ id, title }) => <li key={id ?? title}>未通过 · {title}</li>)}
        </ul>}
      </li>;
    })}</ol>
  </details>;
}

function RetainedProjectContent({ drafts, pending, description, projectTitle }) {
  const answers = Object.entries(drafts).filter(([key, text]) => key.startsWith('answer:') && Boolean(text));
  const earlierGoals = Object.entries(drafts).filter(([key, text]) => key.startsWith('instruction:submitted:') && Boolean(text));
  const submitted = pending?.body?.instruction ?? pending?.body?.answer;
  const otherDrafts = Object.entries(drafts).filter(([key, text]) => key.startsWith('draft-conflict:') && Boolean(text));
  if (!drafts.instruction && !answers.length && !earlierGoals.length && !otherDrafts.length && !submitted) return null;
  return <section className="retained-content" aria-label="本机保留的内容">
    {projectTitle && <h3>{projectTitle}</h3>}
    {description && <p>{description}</p>}
    {drafts.instruction && <><h3>应用需求草稿</h3><p className="instruction">{drafts.instruction}</p></>}
    {earlierGoals.length > 0 && <><h3>保留的原生成需求</h3>{earlierGoals.map(([key, text]) => <p className="instruction" key={key}>{text}</p>)}</>}
    {answers.length > 0 && <><h3>保留的澄清答复</h3>{answers.map(([key, text]) => <p className="instruction" key={key}>{text}</p>)}</>}
    <OtherDrafts drafts={otherDrafts} />
    {submitted && <><h3>待核对的原请求内容</h3><p className="instruction">{submitted}</p></>}
  </section>;
}

function questionFromRun(run, questionId) {
  if (!run) return null;
  if (run.questionId === questionId) return run.question;
  return run.events?.find(({ kind, payload }) => kind === 'clarification.requested' && payload.questionId === questionId)?.payload.question;
}

function RetainedConflictAnswer({ saved, activeAnswer, restoreAnswer, readOriginalRun, disabled }) {
  const [, runId, questionId] = saved.answerKey.split(':');
  const [lookup, setLookup] = useState(null);
  const question = saved.question || lookup?.question;

  async function readOriginalQuestion() {
    setLookup({ loading: true });
    try {
      const original = await readOriginalRun(runId);
      const question = questionFromRun(original, questionId);
      setLookup({ question, missing: !question });
    } catch {
      setLookup({ failed: true });
    }
  }

  return <div>
    <p>{question || '一份保留的澄清答复'}</p>
    <p className="instruction">{saved.text}</p>
    {question && <details>
      <summary>查看答复来源</summary>
      <p>原运行编号 {runId}。原问题编号 {questionId}。</p>
    </details>}
    {!question && <>
      <p>原运行编号 {runId}。原问题编号 {questionId}。</p>
      {readOriginalRun && <button type="button" className="secondary" onClick={readOriginalQuestion} disabled={lookup?.loading}>
        {lookup?.loading ? '正在读取原问题…' : '查看原澄清问题'}</button>}
      {lookup?.failed && <p role="status">暂时无法核对原问题，可以重试。</p>}
      {lookup?.missing && <p role="status">在原运行中找不到这道问题。</p>}
    </>}
    {restoreAnswer && saved.answerKey === activeAnswer && <button type="button" className="secondary" disabled={disabled}
      onClick={() => restoreAnswer(saved)}>恢复这份答复</button>}
  </div>;
}

function OtherDrafts({ drafts, versions = [], restore, restoreAnswer, activeAnswer, questionForAnswer, readOriginalRun, disabled }) {
  if (!drafts.length) return null;
  return <details className="run-history">
    <summary>保留的其他草稿</summary>
    {drafts.map(([key, value]) => {
      const priorAnswer = typeof value === 'string' && /^draft-conflict:(answer:[^:]+:[^:]+):[^:]+$/.exec(key)?.[1];
      const saved = priorAnswer ? { text: value, answerKey: priorAnswer } : value;
      if (typeof saved === 'string') return <p className="instruction" key={key}>{saved}</p>;
      if (saved.answerKey) return <RetainedConflictAnswer key={key}
        saved={{ ...saved, question: saved.question || questionForAnswer?.(saved.answerKey) }}
        activeAnswer={activeAnswer} restoreAnswer={restoreAnswer} readOriginalRun={readOriginalRun} disabled={disabled} />;
      const base = versions.find(({ id }) => id === saved.base);
      return <div key={key}>
        <p className="instruction">{saved.text}</p>
        {base && <p>修改基准版本 {base.label}</p>}
        {restore && <button className="secondary" type="button" disabled={disabled} onClick={() => restore(saved)}>恢复这份草稿</button>}
      </div>;
    })}
  </details>;
}

function LocalDraftsFromUnavailableProjects({ projects, offline = false }) {
  let localKeys;
  try { localKeys = Object.keys(localStorage).filter((key) => key.startsWith(storageScope)).map((key) => key.slice(storageScope.length)); } catch { return null; }
  const listed = new Set((projects ?? []).map(({ id }) => id));
  const titles = readLocal(projectTitlesKey, {});
  const missing = new Set();
  for (const key of localKeys) {
    if (!key.startsWith(projectDraftPrefix)) continue;
    const [projectId] = key.slice(projectDraftPrefix.length).split(':', 1);
    if (!listed.has(projectId)) missing.add(projectId);
  }
  return [...missing].map((projectId) => <RetainedProjectContent key={projectId}
    drafts={readLocal(projectDraftKey(projectId), {})} pending={readLocal(`${projectDraftKey(projectId)}:pending`)}
    projectTitle={titles[projectId]} description={offline ? '暂时无法核对项目状态。可以复制本机保存的内容。' : '这个项目不在当前会话的项目列表中。可以复制本机保存的内容。'} />);
}

function Preview({ versions, revision, setRevision, project, building }) {
  const [view, setView] = useState(null);
  const [report, setReport] = useState(null);
  const [download, setDownload] = useState('');
  const [expired, setExpired] = useState(false);
  const [nonce, setNonce] = useState(0);
  const frame = useRef(null);
  const sourceRequest = useRef(null);
  const [proposedDownload, setProposedDownload] = useState(null);
  const key = `${revision ?? ''}:${nonce}`;
  const archived = Boolean(project.archived_at);
  const chosen = versions.find((version) => version.id === revision);
  useEffect(() => () => { sourceRequest.current?.abort(); }, [revision, archived]);
  async function verifyPreview(ticket) {
    if (ticket.expiresAt <= Date.now()) throw new Error('Preview ticket expired');
    const response = await fetch(ticket.url, { method: 'HEAD', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000) });
    if (!response.ok || ticket.expiresAt <= Date.now()) throw new Error('Preview entry unavailable');
  }
  useEffect(() => {
    if (!revision || archived) return;
    let alive = true;
    post(`/versions/${revision}/preview-ticket`).then(async (ticket) => {
      await verifyPreview(ticket);
      if (alive) setView({ key, ticket, startupDeadline: Date.now() + 8000 });
    }).catch(
      () => { if (alive) setView({ key, error: true }); },
    );
    return () => { alive = false; };
  }, [revision, archived, key]);

  function reloadPreview() {
    setExpired(false);
    setNonce((value) => value + 1);
  }

  function failPreview(attempt) {
    setView((current) => current === attempt ? { ...attempt, error: true } : current);
  }

  useLayoutEffect(() => {
    if (view?.key !== key || !view.ticket) return;
    const expiresIn = Math.max(0, view.ticket.expiresAt - Date.now());
    function ready(event) {
      if (event.origin !== 'null' || event.source !== frame.current?.contentWindow || event.data?.token !== view.ticket.readinessToken) return;
      const type = event.data?.type;
      if (type === 'workbench-preview-download' && view.ticket.downloadName && event.data.fileName === view.ticket.downloadName &&
          event.data.bytes instanceof ArrayBuffer && event.data.bytes.byteLength <= 2_000_000) {
        setProposedDownload({ ticket: view.ticket, payload: event.data });
      }
      if (['workbench-preview-starting', 'workbench-preview-loading-unconfirmed', 'workbench-preview-startup-cleared'].includes(type)) {
        setView((current) => {
          if (current?.ticket !== view.ticket || current.startupSignal === type) return current;
          if (current.confirmed) return type === 'workbench-preview-starting'
            ? { ...current, confirmed: false, timedOut: false, startupSignal: type, startupDeadline: Date.now() + 8000 } : current;
          return { ...current, startupSignal: type };
        });
      }
      if (event.data?.type === 'workbench-preview-ready') setView((current) => current?.ticket === view.ticket && !current.confirmed
        ? { ...current, confirmed: true, timedOut: false, startupSignal: null } : current);
      if (event.data?.type === 'workbench-preview-failed') setView((current) => current?.ticket === view.ticket ? { ...current, error: true } : current);
    }
    window.addEventListener('message', ready);
    const timeout = view.confirmed ? setTimeout(() => setExpired(true), expiresIn)
      : view.timedOut || view.error ? undefined : setTimeout(() => setView((current) => current === view ? { ...current, timedOut: true } : current),
        Math.max(0, Math.min(view.startupDeadline - Date.now(), expiresIn)));
    return () => { window.removeEventListener('message', ready); clearTimeout(timeout); };
  }, [key, view]);

  async function showEvidence() {
    const requested = revision;
    const attempt = Symbol();
    setReport({ version: requested, attempt, loading: true });
    try {
      if (!/^[a-f0-9]{64}$/.test(chosen?.artifact_digest ?? '') || !chosen.run_id) throw new Error('Invalid version identity');
      const [result, generation] = await Promise.all([api(`/versions/${requested}/evidence`), api(`/runs/${chosen.run_id}`)]);
      const commit = generation.events?.find(({ kind, payload }) => kind === 'version.committed' && payload.versionId === requested);
      if (generation.id !== chosen.run_id || generation.projectId !== project.id || commit?.payload.artifactDigest !== chosen.artifact_digest
          || generation.sourceBaseVersionId !== chosen.parent_version_id || result.artifactDigest !== chosen.artifact_digest || !Array.isArray(result.results)) {
        throw new Error('Artifact identity does not match version');
      }
      setReport((current) => current?.attempt === attempt ? { version: requested, result, generation } : current);
    } catch { setReport((current) => current?.attempt === attempt ? { version: requested, error: true } : current); }
  }

  async function downloadSource(event) {
    event.preventDefault();
    if (download === 'loading') return;
    const source = event.currentTarget.href;
    const controller = new AbortController();
    sourceRequest.current = controller;
    setDownload('loading');
    try {
      const response = await fetch(source, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
      if (!response.ok || !response.headers.get('Content-Disposition')?.startsWith('attachment;')) throw new Error('Source unavailable');
      const content = await response.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(content);
      const link = document.createElement('a');
      link.href = url;
      link.download = `source-${revision}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownload('');
    } catch { if (!controller.signal.aborted) setDownload('error'); }
    finally { if (sourceRequest.current === controller) sourceRequest.current = null; }
  }

  const preview = view?.key === key ? view : null;
  const evidence = report?.version === revision ? report : null;
  const unavailable = '暂时无法打开预览，保存的版本仍保留。';
  let previewFeedback = '正在打开预览…';
  if (preview?.confirmed) previewFeedback = '若预览无响应，可以重新加载此版本。';
  if (expired) previewFeedback = '预览入口已过期。若画面未打开，可以重新加载此版本。';
  if (preview?.timedOut || preview?.error) previewFeedback = unavailable;
  if (preview?.timedOut && !preview.error && preview.startupSignal === 'workbench-preview-starting') previewFeedback = '预览加载超时，应用仍报告加载中。可以重新加载此版本。';
  if (preview?.timedOut && !preview.error && preview.startupSignal === 'workbench-preview-loading-unconfirmed') previewFeedback = '应用仍显示加载提示。可以继续使用预览中可用的控件。';
  if (preview?.error && preview.confirmed) previewFeedback = '预览发生错误。当前页面仍保留，必要时可以重新加载。';
  return <section className="preview" aria-labelledby="preview-heading">
    <div className="preview-bar"><h3 id="preview-heading">应用预览</h3>{versions.length > 0 && <select aria-label="正在查看的应用版本" value={revision ?? ''} onChange={(event) => setRevision(event.target.value)}>{!revision && <option value="" disabled>选择版本</option>}{versions.map((item) => <option key={item.id} value={item.id}>版本 {item.label}{item.id === project.head_version_id ? ' · 当前' : ' · 历史'}</option>)}</select>}</div>
    {!archived && chosen && <p className="preview-version">正在查看版本 {chosen.label}{chosen.id === project.head_version_id ? '（当前）' : '（历史）'}</p>}
    {!archived && preview?.ticket ? <iframe key={key} ref={frame} title="生成应用" src={preview.ticket.url}
      sandbox={defaultFrameSandbox} referrerPolicy="no-referrer"
      onError={() => failPreview(preview)} />
      : building && !revision && !archived ? <div className="preview-build-skeleton" aria-hidden="true">
        <span /><span /><span /><span /><span />
      </div> : <div className="preview-empty" role="status">
        <span className="preview-placeholder-icon" aria-hidden="true">▣</span>
        <p>{archived ? '恢复项目后可打开预览。' : revision ? previewFeedback : '通过验收并保存的版本会显示在这里。'}</p>
      </div>}
    {!archived && preview?.ticket && <p className="preview-version" role="status">{previewFeedback}</p>}
    {!archived && preview?.ticket && proposedDownload?.ticket === preview.ticket && <div className="preview-actions" role="group" aria-label="演示文稿下载">
      <button type="button" onClick={(event) => {
        if (!event.isTrusted) return;
        const saved = approvePptxDownload(event, proposedDownload.payload);
        setProposedDownload(null);
        if (!saved) setDownload('pptx-error');
      }}>下载 PPTX</button><span>{proposedDownload.payload.fileName}</span>
      <button type="button" className="secondary" onClick={() => setProposedDownload(null)}>取消下载</button>
    </div>}
    {download === 'pptx-error' && <p className="error" role="alert">文件无法打开。可以返回应用重新导出。</p>}
    {revision && !archived && <div className="preview-actions">
      <button type="button" className="secondary" aria-describedby="preview-reload-note" onClick={reloadPreview}>重新加载预览</button>
      <a href={`${apiPrefix}/versions/${revision}/source`} onClick={downloadSource}>{download === 'loading' ? '正在获取源码' : '下载源码'}</a>
      <button type="button" className="secondary" disabled={evidence?.loading} onClick={showEvidence}>{evidence?.error ? '重试获取验收结果' : '查看验收结果'}</button>
    </div>}
    {revision && !archived && <p id="preview-reload-note" className="preview-version">重新加载会清空预览中的未保存输入。</p>}
    {!archived && download === 'error' && <p className="error" role="alert">当前版本的源码暂时无法下载，可以重试。</p>}
    {!archived && evidence?.error && <p className="error" role="alert">当前版本的验收结果暂时无法读取，可以重试。</p>}
    {!archived && evidence?.result && <div className="evidence">
      <h4>验收结果</h4><p>{evidence.result.results.filter((item) => item.passed).length}/{evidence.result.results.length} 条检查通过</p>
      <ul>{evidence.result.results.map((item) => <li key={item.id}>{item.passed ? '通过' : '未通过'} · {item.title}</li>)}</ul>
      <dl><dt>版本</dt><dd>{chosen.id}</dd><dt>生成运行</dt><dd>{chosen.run_id}</dd>
        <dt>生成基准</dt><dd>{evidence.generation.sourceBaseVersionId ?? '从空项目生成'}</dd>
        <dt>应用产物摘要</dt><dd><code>{evidence.result.artifactDigest}</code></dd></dl>
      <RunHistory run={evidence.generation} label="该版本的需求与生成记录" />
    </div>}
  </section>;
}

function ProjectWorkbench({ id, focusComposer, listedArchived, refreshProjects, workspaceEpoch, unsavedProjects }) {
  const stash = projectDraftKey(id);
  const [project, setProject] = useState(null);
  const [versions, setVersions] = useState([]);
  const [revision, setRevision] = useState(() => viewedVersion(stash));
  const [baseRevision, setBaseRevision] = useState(null);
  const [historicalRequest, setHistoricalRequest] = useState(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [run, setRun] = useState(null);
  const [dirtyDrafts] = useState(() => unsavedProjects.get(id) ?? {});
  const [drafts, setDrafts] = useState(() => ({ ...readLocal(stash, {}),
    ...Object.fromEntries(Object.entries(dirtyDrafts).map(([key, edit]) => [key, edit.value])) }));
  const draftView = useRef(drafts);
  const [pending, setPending] = useState(() => readLocal(`${stash}:pending`));
  const [generationConflict, setGenerationConflict] = useState(null);
  const [canReplay, setCanReplay] = useState(false);
  const [sending, setSending] = useState('');
  const [message, setMessage] = useState('');
  const [invalidDraftKey, setInvalidDraftKey] = useState(null);
  const [connectedIssue, setConnectedIssue] = useState(false);
  const [runDetailsUnavailable, setRunDetailsUnavailable] = useState(false);
  const [reconciledRun, setReconciledRun] = useState(null);
  const [cancelCheck, setCancelCheck] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(() => Object.keys(dirtyDrafts).length > 0);
  const [savingDraft, setSavingDraft] = useState(false);
  const [confirmedAt, setConfirmedAt] = useState(null);
  const [retryHistory, setRetryHistory] = useState(null);
  const [previousBuiltDraft, setPreviousBuiltDraft] = useState(null);
  const [viewedProposalPreview, setViewedProposalPreview] = useState(null);
  const sequence = useRef(0);
  const knownHead = useRef(null);
  const streamOpen = useRef(false);
  const mounted = useRef(true);
  const gate = useRef(false);
  const composer = useRef(null);
  const focused = useRef(false);

  const runId = run?.id;
  const running = busy(run);
  const lastStage = run?.events?.findLast(({ kind }) => eventLabels[kind]);
  const awaiting = run?.status === 'waiting_for_user' && Boolean(run.questionId);
  const archived = Boolean(project?.archived_at);
  const observedProjectId = project?.id;
  useEffect(() => {
    if (observedProjectId && listedArchived !== archived && !pending) {
      refreshProjects().catch(() => setMessage('项目已更新，暂时无法刷新项目列表。'));
    }
  }, [observedProjectId, listedArchived, archived, pending, refreshProjects]);
  const draftKey = awaiting ? `answer:${runId}:${run.questionId}` : 'instruction';
  const input = drafts[draftKey] ?? '';
  const questionEvent = awaiting && run?.projectId === id ? run.events?.findLast(({ kind, payload }) =>
    kind === 'clarification.requested' && payload.questionId === run.questionId) : null;
  const suggestedAnswer = questionEvent?.payload.suggestion;
  const suggestion = !runDetailsUnavailable && typeof suggestedAnswer === 'string' && suggestedAnswer.trim().length > 0 &&
    suggestedAnswer.length <= 3000 ? suggestedAnswer : null;
  const lastProposal = running && run?.projectId === id ? run.events?.findLast(({ kind, payload }) =>
    kind === 'clarification.requested' && payload.draft) : null;
  const proposalConfirmed = lastProposal && run.events.some(({ kind, payload }) =>
    kind === 'specification.confirmed' && payload.questionId === lastProposal.payload.questionId);
  const proposal = questionEvent?.payload.draft ? questionEvent.payload : !awaiting && !proposalConfirmed ? lastProposal?.payload : null;
  const proposalKey = proposal ? `specification:${runId}:${proposal.questionId}` : null;
  const reviewingDraft = Boolean(questionEvent?.payload.draft);
  const viewingDraft = Boolean(proposal && (!revision || viewedProposalPreview !== proposalKey));
  const proposalFields = proposal && {
    goal: drafts[`${proposalKey}:goal`] ?? proposal.draft.goal,
    features: drafts[`${proposalKey}:features`] ?? proposal.draft.features.join('\n'),
    assumptions: drafts[`${proposalKey}:assumptions`] ?? proposal.draft.assumptions.join('\n'),
  };
  const earlierProposals = Object.entries(drafts).filter(([key, text]) => key.startsWith('specification:') &&
    (!proposalKey || !key.startsWith(`${proposalKey}:`)) && typeof text === 'string' && Object.hasOwn(proposalFieldLabels, key.split(':').at(-1)));
  const composerPending = pending && pending.kind !== 'generate' && !(awaiting && pending.kind === 'answer' && pending.body.questionId !== run.questionId);
  const proposalReadOnly = !reviewingDraft || Boolean(sending) || Boolean(pending) || runDetailsUnavailable;
  const retryOfRunId = run?.events?.find(({ kind }) => kind === 'run.queued')?.payload.retryOfRunId;
  const draftResult = run?.draft ? run : (running || ['failed', 'cancelled'].includes(run?.status)) &&
    previousBuiltDraft?.id === retryOfRunId ? previousBuiltDraft : null;
  const retainedAnswers = Object.entries(drafts).filter(([key, text]) => key.startsWith('answer:') && key !== draftKey && Boolean(text));
  const retainedGoals = Object.entries(drafts).filter(([key, text]) => key.startsWith('instruction:submitted:') && Boolean(text));
  const canReleaseGenerationConflict = pending?.kind === 'generate' && generationConflict === (pending.token ?? pending.body.requestId);
  const maxLength = awaiting ? 3000 : 8000;
  const recovered = run?.status === 'failed' || run?.status === 'cancelled';
  const needsScopeEdit = run?.status === 'failed' && ['runtime_unsupported', 'verification_limit'].includes(failureCode(run));
  const unchangedScope = needsScopeEdit && input.trim() === run.instruction?.trim();
  const retryInspection = recovered && run.events?.find(({ kind }) => kind === 'run.queued')?.payload.mode === 'inspect';
  const overLimit = input.length > maxLength;
  const committed = run?.events?.findLast(({ kind }) => kind === 'version.committed')?.payload;
  const committedVersion = committed && versions.find((version) => version.id === committed.versionId && version.run_id === runId
    && /^[a-f0-9]{64}$/.test(version.artifact_digest) && version.artifact_digest === committed.artifactDigest);

  async function updateDraft(key, value, baseVersion = baseRevision, acceptedRun = null) {
    if (!mounted.current) return false;
    const edits = key === 'instruction' ? { [key]: value, [instructionBaseKey]: value.trim() ? baseVersion : null, [instructionRunKey]: acceptedRun } : { [key]: value };
    for (const [field, draft] of Object.entries(edits)) {
      const base = dirtyDrafts[field] ? dirtyDrafts[field].base : draftView.current[field];
      dirtyDrafts[field] = { base, value: draft };
    }
    unsavedProjects.set(id, dirtyDrafts);
    draftView.current = { ...draftView.current, ...edits };
    setDrafts(draftView.current);
    setSavingDraft(true);
    const saved = await lockRequestSlot(stash, () => {
      const unsaved = Object.entries(dirtyDrafts);
      if (!unsaved.length) return true;
      const next = { ...readLocal(stash, {}) };
      const instruction = dirtyDrafts.instruction;
      const base = dirtyDrafts[instructionBaseKey];
      if (instruction && base && next.instruction?.trim()) {
        const storedBase = next[instructionBaseKey] ?? null;
        const previousMatches = next.instruction === instruction.base && storedBase === (base.base ?? null);
        const incomingMatches = next.instruction === instruction.value && storedBase === (base.value ?? null);
        if (!previousMatches && !incomingMatches) {
          next[`draft-conflict:instruction:${crypto.randomUUID()}`] = { text: next.instruction, base: storedBase };
        }
      }
      for (const [field, edit] of unsaved) {
        const stored = next[field];
        if (field !== 'instruction' && field !== instructionBaseKey && field !== instructionRunKey && stored && stored !== edit.base && stored !== edit.value) {
          next[`draft-conflict:${field}:${crypto.randomUUID()}`] = field.startsWith('answer:')
            ? { text: stored, answerKey: field, question: field === draftKey ? run.question : null } : stored;
        }
        next[field] = edit.value;
      }
      if (!remember(stash, next)) return false;
      for (const [field] of unsaved) delete dirtyDrafts[field];
      if (unsavedProjects.get(id) === dirtyDrafts) unsavedProjects.delete(id);
      draftView.current = next;
      if (mounted.current) setDrafts(next);
      return true;
    });
    if (mounted.current) {
      setSavingDraft(false);
      setSaveFailed(!saved);
    }
    return saved;
  }

  function selectRevision(version) {
    setRevision(version);
    viewedVersion(stash, version === project.head_version_id ? null : version);
  }

  function selectBase(version) {
    setHistoricalRequest(null);
    setBaseRevision(version);
    const instruction = draftView.current.instruction;
    if (instruction?.trim()) void updateDraft('instruction', instruction, version);
  }

  function restoreDraft(saved) {
    setHistoricalRequest(null);
    setBaseRevision(saved.base);
    void updateDraft('instruction', saved.text, saved.base);
    composer.current?.focus();
  }

  async function updateReceiptDraft(expected, changes) {
    return lockRequestSlot(stash, () => {
      const stored = readLocal(stash, {});
      const edited = Object.hasOwn(dirtyDrafts, 'instruction') || Object.hasOwn(dirtyDrafts, instructionBaseKey);
      const matches = !edited && Object.entries(expected).every(([key, value]) => stored[key] === value);
      const next = matches ? { ...stored, ...changes } : stored;
      if (matches && !remember(stash, next)) return false;
      if (mounted.current && !edited) {
        draftView.current = { ...next, ...Object.fromEntries(Object.entries(dirtyDrafts).map(([key, draft]) => [key, draft.value])) };
        setDrafts(draftView.current);
      }
      return matches;
    });
  }

  function retainPending(value, expected = pending, allowDetached = false) {
    const key = `${stash}:pending`;
    return lockRequestSlot(key, () => {
      if (!mounted.current && !allowDetached) return false;
      const saved = readLocal(key);
      const identity = (operation) => operation?.token ?? operation?.body?.requestId;
      if (identity(saved) !== identity(expected)) {
        if (mounted.current) {
          setPending(saved);
          setCanReplay(false);
        }
        return false;
      }
      if (!remember(key, value)) {
        if (mounted.current) setSaveFailed(true);
        return false;
      }
      if (mounted.current) {
        setPending(value);
        setCanReplay(false);
      }
      return true;
    });
  }

  async function load({ allowSavedVersion = false } = {}) {
    const ticket = ++sequence.current;
    let current;
    let history;
    let latest;
    let commit;
    let latestUnavailable;
    let coherent = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      current = await api(`/projects/${id}`);
      const currentRun = current.activeRun ?? current.latestRun;
      const runRead = currentRun ? api(`/runs/${currentRun}`).catch((error) => {
        if (!allowSavedVersion || !uncertain(error)) throw error;
        return undefined;
      }) : null;
      [history, latest] = await Promise.all([api(`/projects/${id}/versions`), runRead]);
      latestUnavailable = latest === undefined;
      const rechecked = await api(`/projects/${id}`);
      if (ticket !== sequence.current || !mounted.current) return null;
      commit = latest?.events?.findLast(({ kind }) => kind === 'version.committed')?.payload;
      if (rechecked.activeRun !== current.activeRun || rechecked.latestRun !== current.latestRun || rechecked.head_version_id !== current.head_version_id) continue;
      if (latestUnavailable && rechecked.head_version_id && !history.some((version) => version.id === rechecked.head_version_id && version.project_id === id)) continue;
      if (!latestUnavailable && (latest?.events?.at(-1)?.seq ?? 0) !== rechecked.runEventSequence) continue;
      if (commit && (commit.versionId !== rechecked.head_version_id || !history.some((item) => item.id === commit.versionId && item.run_id === latest.id && item.artifact_digest === commit.artifactDigest))) continue;
      current = rechecked;
      coherent = true;
      break;
    }
    if (!coherent) throw new Error('Project state changed while checking the selected version');
    setProject(current);
    setVersions(history.map((version, index) => ({ ...version, label: history.length - index })));
    const previousHead = knownHead.current;
    knownHead.current = current.head_version_id;
    const previousDraft = draftView.current;
    const draftBase = previousDraft[instructionBaseKey];
    const deliveredDraft = commit?.versionId === current.head_version_id && Boolean(latest) && latest.id === previousDraft[instructionRunKey]
      && latest.sourceBaseVersionId === draftBase && latest.instruction === previousDraft.instruction?.trim()
      && await updateReceiptDraft({ instruction: previousDraft.instruction, [instructionBaseKey]: draftBase, [instructionRunKey]: latest.id },
        { [instructionBaseKey]: current.head_version_id, [instructionRunKey]: null });
    if (ticket !== sequence.current || !mounted.current) return null;
    if (deliveredDraft) {
      viewedVersion(stash, null);
    }
    const draft = draftView.current;
    setRevision((selected) => deliveredDraft ? current.head_version_id
      : selected !== previousHead && history.some((version) => version.id === selected) ? selected : current.head_version_id);
    setBaseRevision((selected) => {
      if (deliveredDraft) return current.head_version_id;
      if (draft.instruction?.trim() && typeof draft[instructionBaseKey] === 'string') {
        return history.some((version) => version.id === draft[instructionBaseKey]) ? draft[instructionBaseKey] : null;
      }
      return selected !== previousHead && history.some((version) => version.id === selected) ? selected : current.head_version_id;
    });
    const currentRun = current.activeRun ?? current.latestRun;
    if (latestUnavailable) setRun((known) => known?.id === currentRun ? known : null);
    else setRun(latest ?? null);
    setRunDetailsUnavailable(latestUnavailable);
    if (!latestUnavailable) setConfirmedAt(new Date(current.observedAt));
    else if (run?.id !== currentRun) setConfirmedAt(null);
    setLoadFailed(false);
    return { current, latest, latestUnavailable };
  }

  useEffect(() => {
    mounted.current = true;
    load({ allowSavedVersion: true }).catch(() => setLoadFailed(true));
    return () => { mounted.current = false; sequence.current += 1; };
  }, [id]);

  useEffect(() => {
    if (focusComposer && project && !focused.current) { focused.current = true; composer.current?.focus(); }
  }, [focusComposer, project]);

  useEffect(() => {
    if (!runId || !running) return;
    const after = run.events?.at(-1)?.seq ?? 0;
    const stream = new EventSource(`${apiPrefix}/runs/${runId}/events?after=${after}`);
    let closed = false;
    let reading = false;
    let refreshNeeded = false;
    async function refresh() {
      refreshNeeded = true;
      if (reading) return;
      reading = true;
      try {
        while (refreshNeeded && !closed) {
          refreshNeeded = false;
          try {
            const current = await load();
            if (!closed && current) showStreamStatus(current.latest);
          } catch { if (!closed) setConnectedIssue(true); }
        }
      } finally { reading = false; }
    }
    stream.onopen = () => { streamOpen.current = true; void refresh(); };
    stream.onerror = () => { streamOpen.current = false; setConnectedIssue(true); };
    stream.onmessage = refresh;
    return () => { closed = true; streamOpen.current = false; stream.close(); };
  }, [runId, running, id]);

  function showStreamStatus(latest) {
    setConnectedIssue(busy(latest) && !streamOpen.current);
  }

  async function readRecoveryRun(originalId, epoch) {
    const original = await reconcile(`/runs/${originalId}`, epoch);
    if (original.id !== originalId || original.projectId !== id) {
      const error = new Error('恢复记录不属于当前项目');
      error.recoveryMismatch = true;
      throw error;
    }
    return original;
  }

  useEffect(() => {
    if (!retryOfRunId || run.status === 'succeeded') return;
    let active = true;
    void readRecoveryRun(retryOfRunId, workspaceEpoch).then((original) => {
      if (active && original.draft) setPreviousBuiltDraft(original);
    }).catch(() => {});
    return () => { active = false; };
  }, [id, retryOfRunId, run?.status === 'succeeded', workspaceEpoch]);

  async function showRetryHistory() {
    try {
      const original = await readRecoveryRun(retryOfRunId, workspaceEpoch);
      setRetryHistory({ id: retryOfRunId, original });
    } catch { setRetryHistory({ id: retryOfRunId, failed: true }); }
  }

  async function releaseRetainedText(operation, key, submitted, message) {
    const saved = readLocal(stash, {});
    const current = dirtyDrafts[key]?.value ?? saved[key];
    const copyKey = current === undefined || current === submitted ? key : `${key}:submitted:${operation.body.requestId}`;
    if (saved[copyKey] !== submitted && !await updateDraft(copyKey, submitted)) {
      setMessage('内容暂时无法保存。原请求仍保留，请先复制内容。');
      return;
    }
    if (await retainPending(null, operation)) setMessage(message);
  }

  function releaseRetainedAnswer(operation, message) {
    return releaseRetainedText(operation, `answer:${operation.runId}:${operation.body.questionId}`, operation.body.answer, message);
  }

  async function releaseGenerationConflict() {
    if (gate.current || !canReleaseGenerationConflict) return;
    gate.current = true;
    try {
      await releaseRetainedText(pending, 'instruction', pending.body.instruction, '草稿已保留。你可以按当前项目状态继续。');
    } finally { gate.current = false; }
  }

  function retryOpen() {
    setMessage('');
    load({ allowSavedVersion: true }).catch(() => {
      setLoadFailed(true);
      setMessage('项目暂时无法读取，请重试打开项目。');
    });
  }

  async function check() {
    if (gate.current) return;
    gate.current = true;
    setCanReplay(false);
    setMessage('');
    try {
      if (!pending && cancelCheck) {
        const original = await readRecoveryRun(cancelCheck, workspaceEpoch);
        await load();
        setCancelCheck(null);
        setReconciledRun({ run: original, label: '已核对取消请求对应的运行' });
        return;
      }
      if (pending && pending.epoch !== workspaceEpoch) {
        setMessage('原工作台会话已失效，无法核对或重试此请求。');
        return;
      }
      if (pending?.kind === 'generate') {
        const { run: accepted, requestDigest } = await reconcile(`/projects/${id}/run-requests/${pending.body.requestId}`, pending.epoch);
        const readback = await load();
        if (!readback) return;
        if (!accepted) { showRetryOption(); return; }
        const { sourceBaseVersionId, expectedHeadVersionId, instruction, retryOfRunId, mode } = pending.body;
        const expected = await requestFingerprint({ sourceBaseVersionId, expectedHeadVersionId, instruction,
          ...(retryOfRunId ? { retryOfRunId } : {}), ...(mode === 'inspect' ? { mode } : {}) });
        if (requestDigest !== expected) {
          setGenerationConflict(pending.token ?? pending.body.requestId);
          setMessage('回执对应的需求或版本与本次请求不一致，已保留请求内容。');
          return;
        }
        await acceptReconciled(pending, '已确认原生成请求', accepted.id);
        return;
      }
      if (pending?.kind === 'answer') {
        const { questionId, requestId } = pending.body;
        await readRecoveryRun(pending.runId, pending.epoch);
        const readReceipt = () => reconcile(`/runs/${pending.runId}/questions/${questionId}/answer-requests/${requestId}`, pending.epoch);
        let receipt = await readReceipt();
        const readback = await load();
        if (!readback) return;
        const questionStillOpen = readback.latest?.id === pending.runId && readback.latest.status === 'waiting_for_user' && readback.latest.questionId === questionId;
        if (receipt.state === 'not-observed') {
          receipt = await readReceipt();
          if (questionStillOpen && receipt.state !== 'not-observed' && !await load()) return;
        }
        const { state, answerSha256 } = receipt;
        if (state === 'accepted') {
          if (answerSha256 !== await requestFingerprint(pending.body.answer)) {
            await releaseRetainedAnswer(pending, '回执属于不同的答复内容。本次答复仍保存在此浏览器。');
            return;
          }
          await acceptReconciled(pending, '已确认原答复', pending.runId);
          return;
        }
        if (state === 'answered-elsewhere' || state === 'request-conflict') {
          await releaseRetainedAnswer(pending, '此问题已由其他请求处理。原答复仍保存在此浏览器。');
        } else if (questionStillOpen) showRetryOption();
        else {
          await releaseRetainedAnswer(pending, '原澄清问题已不再等待答复，原答复可在「保留的澄清答复」中查看。');
        }
        return;
      }
      if (pending?.kind === 'cancel') {
        const original = await readRecoveryRun(pending.runId, pending.epoch);
        if (!busy(original)) {
          await retainPending(null);
          setMessage('已核对发出取消请求的运行，现已结束。');
          setReconciledRun({ run: original, label: '已核对取消请求对应的运行' });
        } else if (pending.body?.requestId) showRetryOption();
        else setMessage('尚未确认取消结果。请继续核对该运行的状态。');
        await load();
        return;
      }
      if (pending?.kind === 'lifecycle' && pending.body?.requestId) {
        const { accepted, commandDigest } = await reconcile(`/projects/${id}/lifecycle-requests/${pending.body.requestId}`, pending.epoch);
        const confirmed = await load();
        if (!confirmed) return;
        if (!accepted) { showRetryOption(); return; }
        const expected = await requestFingerprint({ archived: pending.archiving, expectedRevision: pending.body.expectedRevision });
        if (!await retainPending(null)) return;
        refreshProjects().catch(() => setMessage('项目已更新，暂时无法刷新项目列表。'));
        if (commandDigest !== expected) {
          setMessage('回执对应的归档或恢复请求不同。已核对项目当前状态，可以重新选择操作。');
          return;
        }
        setMessage(`已确认原${pending.archiving ? '归档' : '恢复'}请求，当前项目${confirmed.current.archived_at ? '已归档' : '可用'}。`);
        return;
      }
      const readback = await load({ allowSavedVersion: !pending });
      if (!readback) return;
      if (readback.latestUnavailable) return;
      showStreamStatus(readback.latest);
      if (pending?.kind === 'lifecycle') {
        setMessage('这条历史请求缺少核对信息。本版已停止接收此类请求，可以清除记录后按当前项目状态操作。');
        setCanReplay(true);
      }
    } catch (error) {
      setCanReplay(false);
      if (error.recoveryMismatch) {
        if (pending) await retainPending(null);
        setMessage('恢复记录不属于当前项目，已停止重发。');
      } else setMessage(error.status === 412 ? '原工作台会话已失效，请刷新。' : '暂时无法核对状态，内容已保留。');
    }
    finally { gate.current = false; }
  }

  function showRetryOption() {
    setCanReplay(true);
    setMessage('暂未查到本次操作的回执。可用原请求重试，无需重新输入。');
  }

  async function acceptReconciled(operation, label, originalId) {
    const original = await readRecoveryRun(originalId, operation.epoch);
    if (operation.kind === 'generate') {
      await rememberAcceptedDraft(operation, original);
      await load().catch(() => setConnectedIssue(true));
    }
    await retainPending(null, operation);
    setReconciledRun({ run: original, label });
  }

  async function rememberAcceptedDraft(operation, original) {
    const draft = draftView.current;
    if (operation.kind !== 'generate' || operation.body.mode || original.projectId !== id ||
        draft.instruction?.trim() !== operation.body.instruction || draft[instructionBaseKey] !== operation.body.sourceBaseVersionId) return false;
    return updateReceiptDraft({ instruction: draft.instruction, [instructionBaseKey]: operation.body.sourceBaseVersionId }, { [instructionRunKey]: original.id });
  }

  async function perform(kind, request, effect, unconfirmed, replay = false) {
    if (gate.current || (pending && !replay)) return;
    const operation = { ...unconfirmed, epoch: unconfirmed.epoch ?? workspaceEpoch, token: unconfirmed.token ?? crypto.randomUUID() };
    gate.current = true;
    setSending(kind);
    setMessage('');
    setReconciledRun(null);
    setCancelCheck(null);
    let accepted = false;
    try {
      if (!await retainPending(operation)) {
        setMessage('暂时无法保留此请求，已保留编辑内容。核对当前请求或检查浏览器存储后再试。');
        return;
      }
      const result = await request();
      accepted = true;
      if (kind === 'cancel') {
        if (result.id !== operation.runId || result.projectId !== id) throw new Error('取消回执与发起操作的运行不匹配');
        setReconciledRun({ run: result, label: '取消请求对应的运行' });
        await load({ allowSavedVersion: true });
        await retainPending(null, operation);
        return;
      }
      if (kind === 'answer' || kind === 'generate') {
        await rememberAcceptedDraft(operation, result);
        let readback = await load();
        // A phase event can supersede the immediate read while an accepted answer is being reconciled.
        if (!readback && kind === 'answer' && mounted.current && result.id === operation.runId && result.projectId === id) {
          readback = await load();
        }
        if (!readback) {
          setMessage('操作已受理，正在等待状态核对。');
          return;
        }
        if (readback.latest?.id !== result.id) {
          await acceptReconciled(operation, kind === 'answer' ? '已确认原答复' : '已确认原生成请求', result.id);
        } else await retainPending(null, operation);
        return;
      }
      if (kind === 'lifecycle') {
        if (result.id !== id) throw new Error('项目状态回执与原请求不匹配');
        try {
          if (mounted.current) await load();
        } finally {
          await retainPending(null, operation, true);
          effect(result);
        }
      } else if (await load() && await retainPending(null, operation)) effect(result);
    } catch (error) {
      if (accepted) {
        setConnectedIssue(true);
        setMessage('操作已受理，暂时无法刷新状态。');
      } else if (uncertain(error) || error.status === 412) {
        setMessage(error.status === 412 ? '原工作台会话已失效，请刷新。' : '响应中断，内容已保留，可以核对当前状态。');
      } else {
        if ((kind === 'answer' || kind === 'generate') && error.status === 409) {
          const readback = await load().catch(() => {
            setConnectedIssue(true);
            setMessage('暂时无法核对状态，原请求仍保留。');
            return null;
          });
          if (!readback) return;
        }
        if (kind === 'answer' && error.status === 409) {
          await releaseRetainedAnswer(operation, '澄清问题状态已变化。原答复可在「保留的澄清答复」中查看。');
          return;
        }
        if (kind === 'generate') {
          const notice = error.status === 409 ? '项目状态已变化。原提交内容和当前草稿仍保留。' : '生成请求未受理。原提交内容和当前草稿仍保留。';
          await releaseRetainedText(operation, 'instruction', operation.body.instruction, notice);
          return;
        }
        await retainPending(null, operation);
        if (kind === 'cancel') {
          setCancelCheck(operation.runId);
          setMessage('取消请求未受理。请核对该运行的当前状态。');
        } else setMessage(error.status === 409 ? '状态已变化，已保留内容。请核对后再操作。' : '操作未受理，内容已保留，可以修改后再试。');
        if (error.status === 409) await load().catch(() => setConnectedIssue(true));
      }
    } finally { gate.current = false; setSending(''); }
  }

  function send(event) {
    event.preventDefault();
    if (gate.current || pending || runDetailsUnavailable || (running && !awaiting)) return;
    const retryingInspection = retryInspection && event.nativeEvent.submitter?.value === 'retry-inspection';
    const raw = retryingInspection ? run.instruction : input;
    if (raw.length > maxLength) { setMessage(`请将内容缩短至 ${maxLength} 字以内。`); composer.current?.focus(); return; }
    const submitted = raw.trim();
    if (!submitted) {
      setInvalidDraftKey(draftKey);
      composer.current?.focus();
      return;
    }
    const explicitInspection = !awaiting && event.nativeEvent.submitter?.value === 'inspect';
    const inspecting = explicitInspection || retryingInspection;
    if (!inspecting && unchangedScope) return;
    const sourceBaseVersionId = explicitInspection ? revision : retryingInspection ? run.sourceBaseVersionId : baseRevision;
    if (!awaiting && !sourceBaseVersionId && project.head_version_id) {
      setMessage('草稿对应的版本暂时不可用。请选择修改基准后再提交。');
      return;
    }
    setInvalidDraftKey(null);
    const requestId = crypto.randomUUID();
    const operation = awaiting ? 'answer' : 'generate';
    const body = awaiting ? { requestId, questionId: run.questionId, answer: submitted } :
      { requestId, sourceBaseVersionId, expectedHeadVersionId: project.head_version_id, instruction: submitted,
        ...(recovered && !explicitInspection && (!retryInspection || retryingInspection) ? { retryOfRunId: run.id } : {}),
        ...(inspecting ? { mode: 'inspect' } : {}) };
    const request = { kind: operation, runId, body, epoch: workspaceEpoch };
    if (!awaiting && !inspecting && sourceBaseVersionId && sourceBaseVersionId !== project.head_version_id) setHistoricalRequest(request);
    else submitRun(request);
  }

  function submitRun(operation, replay = false) {
    const target = operation.kind === 'answer' ? `/runs/${operation.runId}/answer` : `/projects/${id}/runs`;
    void perform(operation.kind, () => post(target, operation.body, operation.epoch), undefined, operation, replay);
  }

  function confirmProposal(answer) {
    if (!reviewingDraft || gate.current || pending || sending || runDetailsUnavailable) return;
    submitRun({ kind: 'answer', runId, epoch: workspaceEpoch,
      body: { requestId: crypto.randomUUID(), questionId: questionEvent.payload.questionId, answer } });
  }

  function replayRequest() {
    if (!pending || !canReplay || pending.epoch !== workspaceEpoch || runDetailsUnavailable) return;
    if (pending.kind === 'cancel') cancel(pending, true);
    else if (pending.kind === 'generate' || pending.kind === 'answer') submitRun(pending, true);
    else if (pending.kind === 'lifecycle' && pending.body?.requestId) toggleArchive(pending, true);
    else if (pending.kind === 'lifecycle') void retainPending(null);
  }

  function reuse() {
    if (!input.trim()) {
      const origin = run.sourceBaseVersionId ?? null;
      setBaseRevision(origin);
      void updateDraft('instruction', run.instruction.slice(0, 8000), origin);
    }
    else if (input !== run.instruction) setMessage('保留了已编辑的需求。原需求可在过程记录中查看并复制。');
    composer.current?.focus();
  }

  function continueBuiltDraft() {
    if (!draftResult?.draft.canContinue || running || gate.current || pending || sending || runDetailsUnavailable || archived) return;
    setPreviousBuiltDraft(draftResult);
    submitRun({ kind: 'generate', runId, epoch: workspaceEpoch, body: {
      requestId: crypto.randomUUID(), sourceBaseVersionId: draftResult.sourceBaseVersionId,
      expectedHeadVersionId: draftResult.draft.expectedHeadVersionId, instruction: draftResult.instruction, retryOfRunId: draftResult.id,
    } });
  }

  function cancel(operation = { kind: 'cancel', runId, epoch: workspaceEpoch, body: { requestId: crypto.randomUUID() } }, replay = false) {
    void perform('cancel', () => post(`/runs/${operation.runId}/cancel`, operation.body, operation.epoch), () => {}, operation, replay);
  }

  function toggleArchive(operation = { kind: 'lifecycle', archiving: !archived, epoch: workspaceEpoch,
    body: { requestId: crypto.randomUUID(), expectedRevision: project.lifecycle_revision } }, replay = false) {
    if (runDetailsUnavailable) return;
    setConfirmArchive(false);
    void perform('lifecycle', () => post(`/projects/${id}/${operation.archiving ? 'archive' : 'restore'}`, operation.body, operation.epoch), () => {
      refreshProjects().catch(() => setMessage('项目已更新，暂时无法刷新项目列表。'));
    }, operation, replay);
  }

  if (!project) return <div className="empty">
    <h2>{loadFailed ? '暂时无法打开项目' : '正在打开项目'}</h2>
    {message && <p className="error" role="alert">{message}</p>}
    {loadFailed && <button type="button" onClick={retryOpen}>重试打开项目</button>}
    {loadFailed && pending && <p>本机仍保留待核对的请求。可以重试打开项目以核对结果。</p>}
    {loadFailed && <RetainedProjectContent drafts={drafts} pending={pending} />}
  </div>;
  return <>
    <div className="project-header">
      <div className="project-identity"><h2>{project.title}</h2>{archived && <p className="project-archive-status">已归档</p>}</div>
      <button className="secondary" type="button" disabled={running || Boolean(sending) || Boolean(pending) || runDetailsUnavailable}
        onClick={() => archived ? toggleArchive() : setConfirmArchive(true)}>{archived ? '恢复项目' : '归档项目'}</button>
    </div>
    {confirmArchive && <div className="run-card" role="group" aria-label="确认归档项目">
      <p>归档后，项目会移出进行中列表。版本和已保存的记录会保留，可在「已归档」中恢复。</p>
      <div className="form-actions"><button type="button" onClick={() => toggleArchive()}>确认归档</button>
        <button type="button" className="secondary" onClick={() => setConfirmArchive(false)}>返回项目</button></div>
    </div>}
    <div className="panes">
      <section className="conversation" aria-label="需求和进度">
        <h3 className="panel-title">需求与生成</h3>
        {runDetailsUnavailable ? <div className="run-card">
          {run && <RunProgress run={run} connection />}
          <p role="status">{project.head_version_id ? '暂时无法读取运行状态。已保存的版本仍可查看，请核对运行状态后再提交。'
            : project.activeRun ? '暂时无法读取运行详情。仍可请求取消这次正在进行的运行。' : '暂时无法读取最近的运行详情。请核对状态后再提交。'}</p>
          <button type="button" className="secondary" onClick={check}>核对运行状态</button>
          {run && confirmedAt && <p className="saved-status">上次核对于 <time dateTime={confirmedAt.toISOString()}>{confirmedAt.toLocaleTimeString('zh-CN')}</time>。{lastStage && ` 上次确认进度：${eventLabels[lastStage.kind]}。`}</p>}
          {project.activeRun && <button type="button" className="secondary" disabled={Boolean(pending) || Boolean(sending)}
            onClick={() => cancel({ kind: 'cancel', runId: project.activeRun, epoch: workspaceEpoch, body: { requestId: crypto.randomUUID() } })}>{sending === 'cancel' ? '正在取消…' : '取消运行'}</button>}
        </div> : <RunStatus run={run} connection={connectedIssue} pending={sending ? null : pending} cancelCheck={cancelCheck} project={project} check={check} onReuse={reuse} confirmedAt={confirmedAt} committedVersion={committedVersion} versions={versions} reviewingDraft={reviewingDraft} />}
        {reconciledRun && <aside className="run-card" aria-label="运行核对结果">
          <p role="status">{reconciledRun.label}。该运行的状态为{statusLabels[reconciledRun.run.status] ?? '未知'}。</p>
          {reconciledRun.run.id !== runId && <p>核对运行的需求：{reconciledRun.run.instruction}。下方过程记录对应当前运行。</p>}
        </aside>}
        <form className={`composer${awaiting ? ' composer-awaiting' : ''}`} onSubmit={send} noValidate>
          {!awaiting && !archived && versions.length > 0 && <div className="version-base">
            <label htmlFor="modification-base">修改基准</label>
            <select id="modification-base" value={baseRevision ?? ''} onChange={(event) => selectBase(event.target.value)} disabled={running || Boolean(sending)}>
              {!baseRevision && <option value="" disabled>选择版本</option>}
              {versions.map((version) => <option key={version.id} value={version.id}>版本 {version.label}{version.id === project.head_version_id ? ' · 当前' : ' · 历史'}</option>)}
            </select>
          </div>}
          <label htmlFor="application-goal">{reviewingDraft ? '希望怎样调整方案？' : awaiting ? '澄清答复' : '应用需求'}{!reviewingDraft && <span aria-hidden="true">（必填）</span>}</label>
          <ComposerField key={draftKey} fieldKey={draftKey} suggestion={suggestion} id="application-goal" ref={composer} required
            aria-describedby={`draft-status${invalidDraftKey === draftKey ? ' goal-error' : ''}`}
            aria-invalid={overLimit || invalidDraftKey === draftKey || undefined}
            placeholder={reviewingDraft ? '说明希望调整的内容…' : awaiting ? '补充你的选择…' : archived ? '可查询或恢复归档项目…' : '描述你想做的应用…'}
            value={input} readOnly={(running && !awaiting) || Boolean(sending) || Boolean(composerPending)}
            onChange={(value) => { updateDraft(draftKey, value); setHistoricalRequest(null); setInvalidDraftKey(null); setMessage(''); }} />
          {invalidDraftKey === draftKey && <p id="goal-error" className="error" role="alert">{awaiting ? '请填写答复。' : '请描述你想做的应用。'}</p>}
          <p id="draft-status" className={`draft-status${overLimit ? ' error' : ''}`}>{input.length} / {maxLength} 字。 {overLimit && '内容超出上限，缩短后才能提交。 '}{savingDraft ? '正在保存草稿…' : saveFailed ? '草稿尚未保存。关闭或刷新标签页前，请先复制内容。' : input && '草稿已保存在此浏览器。'}</p>
          {pending?.kind === 'generate' && !sending && <p>可以继续编辑草稿。使用原请求重试时，仍会提交此前的内容。</p>}
          {message && <p className="error" role="alert">{message}</p>}
          {unchangedScope && <p>请先调整当前不受支持的要求，再提交。</p>}
          <div className="form-actions">
            {(!running || awaiting) && <button type="submit" disabled={Boolean(sending) || Boolean(pending) || overLimit || runDetailsUnavailable || unchangedScope}>{sending ? '正在提交…' : reviewingDraft ? '发送调整要求' : awaiting ? '发送答复并继续' : needsScopeEdit ? '提交调整后的需求' : recovered && !retryInspection ? '使用保留需求重新运行' : project.head_version_id || archived ? '发送指令' : '生成应用'}</button>}
            {retryInspection && <button type="submit" value="retry-inspection" className="secondary" disabled={Boolean(sending) || Boolean(pending) || runDetailsUnavailable}>重新查询所选版本</button>}
            {!running && revision && <button type="submit" value="inspect" className="secondary" disabled={Boolean(sending) || Boolean(pending) || overLimit || runDetailsUnavailable}>查询正在查看的版本</button>}
            {running && !runDetailsUnavailable && <button type="button" className="secondary" onClick={() => cancel()} disabled={Boolean(sending) || Boolean(pending)}>{sending === 'cancel' ? '正在取消…' : '取消运行'}</button>}
            {canReleaseGenerationConflict && <button type="button" className="secondary" onClick={releaseGenerationConflict}>保留草稿，清除冲突请求</button>}
            {pending && canReplay && <button type="button" className="secondary" onClick={replayRequest}>{pending.kind === 'lifecycle' && !pending.body?.requestId ? '清除本地请求记录' : '用原请求重试'}</button>}
          </div>
          {historicalRequest && <div className="run-card" role="group" aria-label="确认修改基准">
            <p>这次从版本 {versions.find((version) => version.id === historicalRequest.body.sourceBaseVersionId)?.label} 继续。当前和历史版本均会保留。</p>
            <div className="form-actions"><button type="button" onClick={() => {
              const approved = historicalRequest;
              setHistoricalRequest(null);
              if (approved.body.expectedHeadVersionId !== project.head_version_id) setMessage('当前已保存的版本已变化。请核对后再提交。');
              else submitRun(approved);
            }}>确认使用历史基准</button>
              <button type="button" className="secondary" onClick={() => setHistoricalRequest(null)}>返回编辑</button></div>
          </div>}
        </form>
        <RunHistory run={run} label={runDetailsUnavailable && run ? '上次核对的运行过程' : undefined} />
        {retryOfRunId && <div className="run-history">
          <button type="button" className="secondary" onClick={showRetryHistory}>查看重试前的运行</button>
          {retryHistory?.id === retryOfRunId && (retryHistory.failed ? <p role="alert">暂时无法读取重试前的记录。</p>
            : <RunHistory run={retryHistory.original} label="重试前的需求与过程记录" />)}
        </div>}
        {retainedAnswers.length > 0 && <details className="run-history">
          <summary>保留的澄清答复</summary>
          {retainedAnswers.map(([key, text]) => <p className="instruction" key={key}>{text}</p>)}
        </details>}
        {retainedGoals.length > 0 && <details className="run-history">
          <summary>保留的原生成需求</summary>
          {retainedGoals.map(([key, text]) => <p className="instruction" key={key}>{text}</p>)}
        </details>}
        {earlierProposals.length > 0 && <details className="run-history"><summary>保留的规格编辑</summary>
          {earlierProposals.map(([key, text]) => {
            const field = key.split(':').at(-1);
            const label = proposalFieldLabels[field];
            return <div className="instruction" key={key}>
              <strong>{label}</strong> {text || '已清空'}
              {!proposalReadOnly && label && <div className="form-actions">
                <button type="button" className="secondary" onClick={() => updateDraft(`${proposalKey}:${field}`, text)}>
                  {`恢复${label}${text ? '' : '：已清空'}`}
                </button>
              </div>}
            </div>;
          })}
        </details>}
        <OtherDrafts drafts={Object.entries(drafts).filter(([key, text]) => key.startsWith('draft-conflict:') && Boolean(text))}
          versions={versions} restore={running ? undefined : restoreDraft} disabled={Boolean(sending) || Boolean(pending) || archived || (running && !awaiting)}
          activeAnswer={awaiting ? draftKey : null} questionForAnswer={(key) => {
            const [, originalRunId, questionId] = key.split(':');
            return originalRunId === runId ? questionFromRun(run, questionId) : null;
          }}
          readOriginalRun={(originalRunId) => readRecoveryRun(originalRunId, workspaceEpoch)}
          restoreAnswer={(saved) => { updateDraft(draftKey, saved.text); composer.current?.focus(); }} />
      </section>
      <div className="workbench-result">
        {proposal && revision && <div className="result-switch" role="group" aria-label="结果视图">
          <button type="button" className="secondary" aria-pressed={viewingDraft} onClick={() => setViewedProposalPreview(null)}>方案草案</button>
          <button type="button" className="secondary" aria-pressed={!viewingDraft} onClick={() => setViewedProposalPreview(proposalKey)}>应用预览</button>
        </div>}
        <div hidden={viewingDraft || Boolean(!revision && draftResult && !archived)}>
          <Preview key={`${revision ?? 'empty'}:${archived}`} versions={versions} revision={revision} setRevision={selectRevision} project={project}
            building={!connectedIssue && !runDetailsUnavailable && !runPaused(run) && ['queued', 'running'].includes(run?.status)} />
        </div>
        {draftResult && !archived && <BuiltDraft key={`${draftResult.id}:${draftResult.draft.artifactDigest}`} run={draftResult}
          disabled={Boolean(running || pending || sending || runDetailsUnavailable)} onContinue={continueBuiltDraft} />}
        {proposal && <div hidden={!viewingDraft}>
          <SpecDraft key={proposalKey} proposal={proposal.draft} values={proposalFields}
            onEdit={(field, value) => updateDraft(`${proposalKey}:${field}`, value)} onAdjust={() => composer.current?.focus()}
            onConfirm={confirmProposal} readOnly={proposalReadOnly} />
        </div>}
      </div>
    </div>
  </>;
}

function Workspace({ access }) {
  const [projects, setProjects] = useState(null);
  const [selection, setSelection] = useState(previousSelection);
  const [projectFilter, setProjectFilter] = useState('active');
  const [pendingCreation, setPendingCreation] = useState(() => {
    const record = readLocal(createRequestKey);
    return record?.body ? record : null;
  });
  const [draftName, setDraftName] = useState(previousCreationName);
  const [creating, setCreating] = useState(() => Boolean(pendingCreation));
  const [focusProject, setFocusProject] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  const [workspaceEpoch, setWorkspaceEpoch] = useState(null);
  const [modelReady, setModelReady] = useState(undefined);
  const modelSettings = useRef(null);
  const listSequence = useRef(0);
  const viewSequence = useRef(0);
  const draftNameRef = useRef(draftName);
  const unsavedProjects = useRef(new Map()).current;

  function saveDraftName(name) {
    draftNameRef.current = name;
    setDraftName(name);
    try { sessionStorage.setItem(scoped(createDraftNameKey), name); return true; }
    catch { return false; }
  }

  function clearCreatedName(title) {
    if (draftNameRef.current.trim() === title) saveDraftName('');
  }

  function rememberTitles(items) {
    remember(projectTitlesKey, { ...readLocal(projectTitlesKey, {}), ...Object.fromEntries(items.map(({ id, title }) => [id, title])) });
  }

  async function refreshProjects(epoch = workspaceEpoch) {
    const version = ++listSequence.current;
    const list = epoch ? await reconcile('/projects', epoch) : await api('/projects');
    if (version !== listSequence.current) return list;
    rememberTitles(list);
    setProjects(list);
    setUnavailable(false);
    setSelection((current) => list.some((item) => item.id === current) ? current : list[0]?.id ?? null);
    return list;
  }

  async function openWorkspace() {
    try {
      const { epoch } = await api('/session');
      setWorkspaceEpoch(epoch);
      await refreshProjects(epoch);
    } catch { setUnavailable(true); }
  }

  useEffect(() => { void openWorkspace(); }, []);
  useEffect(() => {
    function warnUnsaved(event) {
      if (!unsavedProjects.size) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warnUnsaved);
    return () => window.removeEventListener('beforeunload', warnUnsaved);
  }, [unsavedProjects]);

  function displayCreated(added, version) {
    listSequence.current += 1;
    rememberTitles([added]);
    setProjects((existing) => [added, ...(existing ?? []).filter((item) => item.id !== added.id)]);
    if (version !== viewSequence.current) return;
    setProjectFilter('active');
    setFocusProject(added.id);
    setSelection(added.id);
    setCreating(false);
  }

  async function create(request) {
    const version = viewSequence.current;
    try {
      const added = await post('/projects', request.body, request.epoch);
      displayCreated(added, version);
    } catch (error) {
      if (error.status === 428) setModelReady(false);
      throw error;
    }
  }

  async function checkCreate(request) {
    const version = viewSequence.current;
    const { project } = await reconcile(`/projects/requests/${request.body.requestId}`, request.epoch);
    if (project && project.title !== request.body.title) throw Object.assign(new Error('Create receipt points to another title'), { createReceiptConflict: true });
    if (project) displayCreated(project, version);
    return project;
  }

  function selectProject(projectId) {
    viewSequence.current += 1;
    setSelection(projectId);
    setCreating(false);
    setFocusProject(null);
  }

  const initial = projects?.length === 0;
  const startingProject = initial || creating;
  const createAllowed = !access || modelReady === true;
  const visibleProjects = projects?.filter(({ archived_at: archived }) => projectFilter === 'all' || Boolean(archived) === (projectFilter === 'archived'));
  const visibleProject = visibleProjects?.find(({ id }) => id === selection) ?? visibleProjects?.[0];
  const visibleSelection = visibleProject?.id;
  useEffect(() => {
    if (visibleSelection && !creating) remember(selectedProjectKey, visibleSelection);
  }, [visibleSelection, creating]);
  const retainedTitle = pendingCreation?.body.title ?? draftName;
  return <div className="app">
    <header className="masthead">
      <div className="mark" aria-hidden="true">✦</div><h1>AI 应用生成器</h1><span className="local-status">本机运行</span>
      <a className="secondary examples-link" href="#examples" data-examples-entry>体验案例</a>
      <ModelSettings key={workspaceEpoch} workspaceEpoch={workspaceEpoch} api={api} ref={modelSettings}
        onProjectReadiness={access ? setModelReady : undefined} />
      {access && <button type="button" className="secondary" onClick={access.logout} disabled={access.busy}>退出工作台</button>}
      {access?.notice && <span className="error" role="alert">{access.notice}</span>}
    </header>
    <aside className="sidebar">
      <div className="sidebar-heading">
        <h2>项目</h2>
        {projects && !initial && <button type="button" className="secondary" onClick={() => { viewSequence.current += 1; setCreating(true); }}>新建项目</button>}
      </div>
      {initial && createAllowed && <p>创建后，项目会出现在这里。</p>}
      {projects && !initial && <label className="project-filter" htmlFor="project-filter">项目范围
        <select id="project-filter" value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)}>
          <option value="active">进行中</option><option value="archived">已归档</option><option value="all">全部</option>
        </select>
      </label>}
      {projects && <nav aria-label="项目列表">{visibleProjects.map((item) => <button key={item.id} aria-current={visibleSelection === item.id && !creating ? 'page' : undefined} onClick={() => selectProject(item.id)}>{item.title}{item.archived_at && <small>已归档</small>}</button>)}</nav>}
    </aside>
    <main className="workbench">
      {unavailable ? <div className="empty">
        <h2>暂时无法读取项目</h2>
        <button type="button" onClick={openWorkspace}>重试读取项目</button>
        {retainedTitle && <section aria-label="本机保留的创建请求">
          <h3>{pendingCreation ? '待核对的项目名称' : '保留的项目名称'}</h3>
          <p className="instruction">{retainedTitle}</p>
          <p>{pendingCreation ? '上次创建的结果尚未确认。重新连接后可核对原请求。' : '重新连接后可继续编辑项目名称。'}</p>
        </section>}
        {pendingCreation && draftName && draftName.trim() !== retainedTitle && <section aria-label="本标签页保留的项目名称">
          <p className="instruction">{draftName}</p>
        </section>}
        <LocalDraftsFromUnavailableProjects offline />
      </div>
        : !projects ? <p role="status">正在读取项目…</p>
          : startingProject ? <>
            {!createAllowed && <section className="empty" aria-labelledby="project-model-title">
              <h2 id="project-model-title">{modelReady === null ? '暂时无法确认模型设置' : '先配置模型，再新建项目'}</h2>
              {modelReady === undefined ? <p role="status">正在读取模型设置…</p>
                : <><p>添加 DeepSeek API Key，检测连接后选择一个可用模型并设为默认。</p>
                  <button type="button" onClick={() => modelSettings.current?.open()}>配置 API Key 和模型</button>
                  <a className="secondary examples-link" href="#examples">先试玩案例</a></>}
            </section>}
            {(createAllowed || pendingCreation) && <ProjectStart initial={initial} create={create} check={checkCreate} close={creating && !initial ? () => selectProject(visibleSelection) : null} workspaceEpoch={workspaceEpoch}
              pending={pendingCreation} setPending={setPendingCreation} draftName={draftName} saveDraftName={saveDraftName} clearCreatedName={clearCreatedName} createAllowed={createAllowed} />}
          </>
            : visibleSelection ? <ProjectWorkbench key={visibleSelection} id={visibleSelection} focusComposer={focusProject === visibleSelection}
              listedArchived={Boolean(visibleProject.archived_at)} refreshProjects={refreshProjects} workspaceEpoch={workspaceEpoch} unsavedProjects={unsavedProjects} />
              : <section className="empty">
                <h2>{projectFilter === 'archived' ? '没有已归档的项目' : '没有进行中的项目'}</h2>
                <button className="secondary" type="button" onClick={() => setProjectFilter(projectFilter === 'archived' ? 'active' : 'archived')}>
                  {projectFilter === 'archived' ? '查看进行中的项目' : '查看已归档的项目'}
                </button>
              </section>}
      {!unavailable && projects && <LocalDraftsFromUnavailableProjects projects={projects} />}
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<InviteAccess api={api} renderWorkspace={(scope, access) => {
  storageScope = scope ? `account:${scope}:` : '';
  return <Workspace access={access} />;
}} />);

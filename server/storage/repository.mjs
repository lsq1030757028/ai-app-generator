import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest, jobToolchainInput, maxAcceptanceCases, plannedPptxExport, rulePlanSchema, specConversionQuestion, validateRulePlan } from '../runner/contracts.mjs';
import { previewReceiptMatches, previewVerifier } from '../runner/preview-entry.mjs';
import { approvedPptxExport } from '../runner/preview-policy.mjs';
import { compileAppSpec } from '../runner/appspec/compiler.mjs';
import { readDraftConfirmation, specDraftInput } from '../runner/spec-draft.mjs';
import { openObjects } from './objects.mjs';
import { createModelSettings } from './model-settings.mjs';

const previewReadinessToken = (token, owner) => digest({ scope: 'preview-readiness', token, owner });
const initialBuildLimit = 3;
const isContinuation = ({ kind, payload }) => kind === 'run.progress' && payload.phase === 'generation' && payload.state === 'continuing';
const isVerificationGrowth = (event) => isContinuation(event) && event.payload.cause === 'verification_growth';
const buildLimit = (events) => initialBuildLimit + Math.min(maxAcceptanceCases - 1, events.filter(isVerificationGrowth).length);

function passedFrozenCases(report, plan) {
  if (report.verifier !== previewVerifier || report.requirementsDigest !== plan.digest || !Array.isArray(report.results) ||
      report.results.length !== plan.cases.length || !['check_failed', 'verified'].includes(report.status)) return null;
  const cases = new Map(plan.cases.map(({ id, ruleId }) => [id, ruleId]));
  const passed = new Set();
  for (const result of report.results) {
    if (!cases.has(result.id) || cases.get(result.id) !== result.ruleId || typeof result.passed !== 'boolean') return null;
    cases.delete(result.id);
    if (result.passed) passed.add(result.id);
  }
  return (report.status === 'verified') === (passed.size === plan.cases.length) ? passed : null;
}

export class CommandError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function openRepository(directory, now = Date.now) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'metadata.sqlite'));
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./recruiter-invites.sql', import.meta.url), 'utf8'));
  const objects = openObjects(join(directory, 'objects'));
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  const models = createModelSettings({ directory, get, all, run, now, CommandError });
  const sessionLifetime = 7 * 24 * 60 * 60 * 1000;
  const transaction = (action, { readOnly = false } = {}) => {
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  function appendEvent(runId, kind, payload = {}) {
    return run(`INSERT INTO run_events
      SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM run_events WHERE run_id = ?`,
    runId, kind, JSON.stringify(payload), now(), runId);
  }

  function requireProject(owner, projectId) {
    const project = get(`SELECT p.*, COALESCE(l.revision, 0) AS lifecycle_revision FROM projects p
      LEFT JOIN project_lifecycle_revisions l ON l.project_id = p.id WHERE p.id = ? AND p.owner_id = ?`, projectId, owner);
    if (!project) throw new CommandError(404, 'Project not found');
    return project;
  }

  function requireRun(owner, runId) {
    const result = get(`SELECT r.* FROM runs r JOIN projects p ON r.project_id = p.id
      WHERE r.id = ? AND p.owner_id = ?`, runId, owner);
    if (!result) throw new CommandError(404, 'Run not found');
    return result;
  }

  function runEvents(runId, after) {
    return all('SELECT seq, kind, payload FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq', runId, after)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
  }

  function builtDraft(task) {
    if (!['queued', 'running', 'failed', 'cancelled'].includes(task.status)) return null;
    const project = get('SELECT head_version_id, archived_at FROM projects WHERE id = ?', task.project_id);
    if (!project || project.archived_at !== null) return null;
    const queued = get("SELECT payload FROM run_events WHERE run_id = ? AND kind = 'run.queued' ORDER BY seq LIMIT 1", task.id);
    const draftRunId = get('SELECT run_id FROM run_source_builds WHERE run_id = ?', task.id)?.run_id ??
      (queued && JSON.parse(queued.payload).draftOriginRunId);
    const cached = draftRunId && get(`SELECT b.* FROM run_source_builds b JOIN runs r ON r.id = b.run_id
      WHERE b.run_id = ? AND r.project_id = ?`, draftRunId, task.project_id);
    if (!cached) return null;
    const build = objects.get(cached.build_digest);
    if (build.status !== 'built' || cached.source_digest !== build.sourceDigest || digest(build.artifact) !== build.artifactDigest) return null;
    const plan = task.plan_json && JSON.parse(task.plan_json);
    return { build, buildDigest: cached.build_digest, originRunId: draftRunId, expectedHeadVersionId: task.expected_head_version_id,
      canContinue: task.status === 'failed' && plan?.route === 'source' && !plan.transition && project.head_version_id === task.expected_head_version_id };
  }

  function requireLease(runId, epoch) {
    const lease = get(`SELECT * FROM runs WHERE id = ? AND lease_epoch = ? AND status = 'running' AND lease_until > ?`,
      runId, epoch, now());
    if (!lease) throw new CommandError(409, 'Run lease has expired');
    return lease;
  }

  function modelAllowance(job, dailyLimit) {
    const day = new Date(now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const daily = get('SELECT model_calls FROM daily_budget WHERE day = ?', day)?.model_calls ?? 0;
    return { day, runAvailable: job.used_model_calls < (job.plan_json === null ? 12 : 20), dailyAvailable: daily < dailyLimit };
  }

  function holdForDailyCapacity(runId, day) {
    const resumeAt = Date.parse(`${day}T00:00:00+08:00`) + 24 * 60 * 60 * 1000;
    run('INSERT INTO run_queue_holds VALUES (?, ?)', runId, resumeAt);
    appendEvent(runId, 'run.paused', { reason: 'service_capacity', resumeAt });
  }

  function verificationGrowth(runId, checkpoint, plan, events) {
    const observation = events.findLast(({ kind }) => kind === 'verification.completed');
    const admission = events.findLast(isVerificationGrowth);
    const report = observation?.payload;
    if (report?.status !== 'check_failed' || observation.seq <= (admission?.seq ?? 0) ||
        events.some((event) => isVerificationGrowth(event) && event.payload.checkpointDigest === checkpoint)) return null;
    const cached = get('SELECT build_digest FROM run_source_builds WHERE run_id = ? AND source_digest = ?', runId, checkpoint);
    if (!cached) return null;
    const { artifact, artifactDigest } = objects.get(cached.build_digest);
    if (report.artifactDigest !== artifactDigest || digest(artifact) !== artifactDigest || !previewReceiptMatches(artifact, report.preview)) return null;
    const completed = new Set();
    const previouslyPassed = new Set();
    let earlier = false;
    for (const { kind, seq, payload } of events) {
      if (seq >= observation.seq) break;
      if (kind === 'build.completed') completed.add(payload.artifactDigest);
      if (kind !== 'verification.completed' || !completed.has(payload.artifactDigest)) continue;
      const passed = passedFrozenCases(payload, plan);
      if (!passed) continue;
      if (payload.artifactDigest === artifactDigest) return null;
      earlier = true;
      for (const id of passed) previouslyPassed.add(id);
    }
    const freshBuild = events.some(({ kind, seq, payload }) => kind === 'build.completed' && payload.artifactDigest === artifactDigest &&
      seq > (admission?.seq ?? 0) && seq < observation.seq);
    const passed = passedFrozenCases(report, plan);
    if (!earlier || !freshBuild || !passed || passed.size <= previouslyPassed.size || [...previouslyPassed].some((id) => !passed.has(id))) return null;
    return { passedCases: passed.size, totalCases: plan.cases.length, artifactDigest };
  }

  function clarification(runId, questionId) {
    return runEvents(runId, 0).find(({ kind, payload }) => kind === 'clarification.requested' && payload.questionId === questionId)?.payload;
  }

  function versionManifest(versionId) {
    const saved = versionId && get('SELECT manifest_digest FROM version_build_manifests WHERE version_id = ?', versionId);
    return saved ? objects.get(saved.manifest_digest) : null;
  }

  const isActive = (projectId) => get(`SELECT id FROM runs WHERE project_id = ?
    AND status IN ('queued','running','waiting_for_user')`, projectId);
  const mostRecentRun = (projectId) => get('SELECT id FROM runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', projectId)?.id ?? null;
  function setArchiveState(project, archived) {
    if (Boolean(project.archived_at) === archived) return;
    run('UPDATE projects SET archived_at = ? WHERE id = ?', archived ? project.archived_at ?? now() : null, project.id);
    run(`INSERT INTO project_lifecycle_revisions (project_id, revision) VALUES (?, 1)
      ON CONFLICT(project_id) DO UPDATE SET revision = revision + 1`, project.id);
    if (archived) {
      run('DELETE FROM preview_tickets WHERE version_id IN (SELECT id FROM versions WHERE project_id = ?)', project.id);
      run('DELETE FROM draft_preview_tickets WHERE run_id IN (SELECT id FROM runs WHERE project_id = ?)', project.id);
    }
  }

  function writeCheckpoint(runId, epoch, { files, revision, previousRevision, callId, inputDigest }, specCandidate = null) {
    objects.put(files, revision);
    return transaction(() => {
      const job = requireLease(runId, epoch);
      if (get('SELECT 1 FROM read_only_runs WHERE run_id = ?', runId)) throw new CommandError(409, 'A read-only run cannot change the workspace');
      const baseline = job.source_base_version_id ? get('SELECT source_digest FROM versions WHERE id = ?', job.source_base_version_id).source_digest : digest({});
      if ((job.checkpoint_digest ?? baseline) !== previousRevision) throw new CommandError(409, 'Workspace revision changed');
      const savedSpec = get('SELECT * FROM run_spec_checkpoints WHERE run_id = ?', runId);
      if (specCandidate) {
        const plan = job.plan_json && JSON.parse(job.plan_json);
        const pinned = get('SELECT 1 FROM run_toolchains WHERE run_id = ?', runId);
      const required = new Map(specCandidate.requiredRules.map(({ rule, capability }) => [rule, capability]));
      if (plan?.schema !== rulePlanSchema || plan.route === 'source' || required.size !== plan.rules.length ||
          plan.rules.some(({ id, capability }) => !required.has(id) || (capability && required.get(id) !== capability)) || !pinned) {
          throw new CommandError(409, 'The specification requires a pinned build and coverage of every frozen rule');
        }
        if (savedSpec && savedSpec.compiler_digest !== specCandidate.release.compilerDigest) throw new CommandError(409, 'The pinned specification compiler changed');
        const representationDigest = objects.put(specCandidate);
        run(`INSERT INTO run_spec_checkpoints (run_id, representation_digest, source_digest, compiler_digest) VALUES (?, ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET representation_digest = excluded.representation_digest, source_digest = excluded.source_digest`,
        runId, representationDigest, revision, specCandidate.release.compilerDigest);
      } else {
        const original = versionManifest(job.source_base_version_id);
        const accepted = job.plan_json && JSON.parse(job.plan_json);
        if (savedSpec || (original && original.mode !== 'source' && accepted?.transition !== 'appspec-to-source')) {
          throw new CommandError(409, 'This run uses a specification as its editing source');
        }
      }
      run('UPDATE runs SET checkpoint_digest = ? WHERE id = ?', revision, runId);
      if (callId) run('INSERT INTO tool_receipts VALUES (?, ?, ?, ?)', runId, callId, inputDigest, JSON.stringify({ status: 'applied', revision, paths: Object.keys(files) }));
      appendEvent(runId, 'workspace.changed', { revision, paths: Object.keys(files) });
    });
  }

  return {
    objects,
    close: () => db.close(),
    createSession() {
      const session = randomUUID();
      run('INSERT INTO sessions VALUES (?, ?)', session, now() + sessionLifetime);
      return session;
    },
    validSession: (session) => Boolean(session && get('SELECT id FROM sessions WHERE id = ? AND expires_at > ?', session, now())),
    inviteSession(token) {
      return token && get('SELECT owner_id,role FROM invite_sessions WHERE token=? AND expires_at>?', token, now());
    },
    openInvite(role, previousToken) {
      return transaction(() => {
        const recruiting = role === 'recruiter';
        const sessionRole = recruiting ? 'reviewer' : role;
        const previous = previousToken && get(
          'SELECT owner_id, role, EXISTS(SELECT 1 FROM recruiter_invite_sessions WHERE token=s.token) AS recruiter FROM invite_sessions s WHERE token=? AND expires_at>?',
          previousToken, now());
        run('DELETE FROM invite_sessions WHERE expires_at<=? OR token=?', now(), previousToken ?? null);
        let owner = role === 'owner' ? get('SELECT owner_id FROM invite_owner WHERE singleton=1')?.owner_id
          : previous?.role === 'reviewer' && Boolean(previous.recruiter) === recruiting ? previous.owner_id : null;
        const end = now() + sessionLifetime;
        if (!owner) {
          owner = randomUUID();
          run('INSERT INTO sessions VALUES (?,?)', owner, role === 'owner' ? Number.MAX_SAFE_INTEGER : end);
          if (role === 'owner') run('INSERT INTO invite_owner VALUES (1,?)', owner);
        } else if (sessionRole === 'reviewer') run('UPDATE sessions SET expires_at=? WHERE id=?', end, owner);
        const token = randomUUID();
        run('INSERT INTO invite_sessions VALUES (?,?,?,?)', token, owner, sessionRole, end);
        if (recruiting) run('INSERT INTO recruiter_invite_sessions VALUES (?)', token);
        return { token, owner };
      });
    },
    closeInvite: (token) => { if (token) run('DELETE FROM invite_sessions WHERE token=?', token); },
    createProject(owner, title, requestId, { requireModel = false } = {}) {
      return transaction(() => {
        const titleDigest = requestId ? digest(title) : null;
        const existing = requestId && get('SELECT title_digest, project_id FROM project_create_requests WHERE owner_id = ? AND request_id = ?', owner, requestId);
        if (existing) {
          if (existing.title_digest !== titleDigest) throw new CommandError(409, 'Request ID already has different inputs');
          return requireProject(owner, existing.project_id);
        }
        if (requireModel && !models.hasUsableDefault(owner)) {
          throw new CommandError(428, '请先添加并检测 DeepSeek API Key，再设置可用的默认模型。');
        }
        const id = randomUUID();
        run('INSERT INTO projects(id, owner_id, title, created_at) VALUES (?, ?, ?, ?)', id, owner, title, now());
        if (requestId) run('INSERT INTO project_create_requests VALUES (?, ?, ?, ?)', owner, requestId, titleDigest, id);
        return requireProject(owner, id);
      });
    },
    projectCreateRequest(owner, requestId) {
      const receipt = get('SELECT project_id FROM project_create_requests WHERE owner_id = ? AND request_id = ?', owner, requestId);
      return receipt ? requireProject(owner, receipt.project_id) : null;
    },
    runRequest(owner, projectId, requestId) {
      requireProject(owner, projectId);
      return get('SELECT * FROM runs WHERE project_id = ? AND request_id = ?', projectId, requestId) ?? null;
    },
    projects: (owner) => all('SELECT * FROM projects WHERE owner_id = ? ORDER BY created_at DESC', owner),
    project: requireProject,
    projectSnapshot(owner, projectId) {
      return transaction(() => {
        const project = requireProject(owner, projectId);
        const activeRun = isActive(projectId)?.id ?? null;
        const latestRun = mostRecentRun(projectId);
        const displayedRun = activeRun ?? latestRun;
        const runEventSequence = displayedRun ? get('SELECT MAX(seq) AS seq FROM run_events WHERE run_id = ?', displayedRun).seq ?? 0 : 0;
        return { project, activeRun, latestRun, runEventSequence, observedAt: now() };
      }, { readOnly: true });
    },
    run: requireRun,
    versions(owner, projectId) {
      requireProject(owner, projectId);
      return all('SELECT * FROM versions WHERE project_id = ? ORDER BY created_at DESC', projectId);
    },
    version(owner, id) {
      const version = get(`SELECT v.*, p.archived_at FROM versions v JOIN projects p ON v.project_id = p.id
        WHERE v.id = ? AND p.owner_id = ?`, id, owner);
      if (!version || version.archived_at) throw new CommandError(404, 'Version not found');
      return version;
    },
    events(owner, runId, after = 0) {
      requireRun(owner, runId);
      return runEvents(runId, after);
    },
    runSnapshot(owner, runId) {
      return transaction(() => {
        const task = requireRun(owner, runId);
        const draft = builtDraft(task);
        return { run: task, events: runEvents(runId, 0), ...(draft ? { draft: {
          artifactDigest: draft.build.artifactDigest, sourceDigest: draft.build.sourceDigest,
          expectedHeadVersionId: draft.expectedHeadVersionId, canContinue: draft.canContinue,
        } } : {}) };
      }, { readOnly: true });
    },
    activeRun(owner, projectId) {
      requireProject(owner, projectId);
      return isActive(projectId)?.id ?? null;
    },
    latestRun(owner, projectId) {
      requireProject(owner, projectId);
      return mostRecentRun(projectId);
    },
    issueTicket(owner, versionId) {
      return transaction(() => {
        const version = get(`SELECT v.id, v.artifact_digest FROM versions v JOIN projects p ON p.id = v.project_id
          JOIN sessions s ON s.id = p.owner_id WHERE v.id = ? AND p.owner_id = ?
          AND p.archived_at IS NULL AND s.expires_at > ?`, versionId, owner, now());
        if (!version) throw new CommandError(404, 'Version not found');
        const token = randomBytes(32).toString('base64url');
        const expiresAt = now() + 60_000;
        run('DELETE FROM preview_tickets WHERE expires_at <= ?', now());
        run('INSERT INTO preview_tickets VALUES (?, ?, ?, ?)', digest(token), owner, versionId, expiresAt);
        return { token, expiresAt, readinessToken: previewReadinessToken(token, owner),
          downloadName: approvedPptxExport(objects.get(version.artifact_digest))?.fileName };
      });
    },
    issueDraftTicket(owner, runId, expectedArtifactDigest) {
      return transaction(() => {
        const draft = builtDraft(requireRun(owner, runId));
        if (!draft) throw new CommandError(404, 'Built draft unavailable');
        if (expectedArtifactDigest && expectedArtifactDigest !== draft.build.artifactDigest) {
          throw new CommandError(409, 'The draft has changed');
        }
        const token = randomBytes(32).toString('base64url');
        const expiresAt = now() + 60_000;
        run('DELETE FROM draft_preview_tickets WHERE expires_at <= ?', now());
        run('INSERT INTO draft_preview_tickets VALUES (?, ?, ?, ?, ?)', digest(token), owner, runId, draft.buildDigest, expiresAt);
        return { token, expiresAt };
      });
    },
    draftSource(owner, runId, expectedSourceDigest) {
      const draft = builtDraft(requireRun(owner, runId));
      if (!draft) throw new CommandError(404, 'Built draft unavailable');
      if (expectedSourceDigest && expectedSourceDigest !== draft.build.sourceDigest) {
        throw new CommandError(409, 'The draft has changed');
      }
      return objects.get(draft.build.sourceDigest);
    },
    ticketArtifact(token, { includeReadiness = false } = {}) {
      const row = get(`SELECT v.artifact_digest, v.report_digest, t.owner_id FROM preview_tickets t JOIN sessions s ON s.id = t.owner_id
        JOIN versions v ON v.id = t.version_id JOIN projects p ON p.id = v.project_id
        WHERE t.token_digest = ? AND t.expires_at > ? AND s.expires_at > ? AND p.archived_at IS NULL
        AND p.owner_id = t.owner_id`, digest(token), now(), now());
      if (!row) {
        const draft = get(`SELECT t.build_digest,t.owner_id FROM draft_preview_tickets t JOIN sessions s ON s.id=t.owner_id
          JOIN runs r ON r.id=t.run_id JOIN projects p ON p.id=r.project_id
          WHERE t.token_digest=? AND t.expires_at>? AND s.expires_at>? AND p.owner_id=t.owner_id AND p.archived_at IS NULL`, digest(token), now(), now());
        if (!draft) throw new CommandError(404, 'Preview expired');
        const { artifact, artifactDigest } = objects.get(draft.build_digest);
        if (digest(artifact) !== artifactDigest) throw new CommandError(409, 'The built draft did not match its artifact');
        return includeReadiness ? { artifact, readinessToken: previewReadinessToken(token, draft.owner_id) } : artifact;
      }
      const artifact = objects.get(row.artifact_digest);
      if (!includeReadiness) return artifact;
      const report = objects.get(row.report_digest);
      if (report.verifier === previewVerifier && !previewReceiptMatches(artifact, report.preview)) {
        throw new CommandError(409, 'The saved version requires a different preview entry');
      }
      return { artifact, readinessToken: previewReadinessToken(token, row.owner_id) };
    },
    lifecycleRequest(owner, projectId, requestId) {
      requireProject(owner, projectId);
      const receipt = get('SELECT command_digest FROM project_lifecycle_requests WHERE project_id = ? AND request_id = ?', projectId, requestId);
      return receipt ? { accepted: true, commandDigest: receipt.command_digest } : { accepted: false };
    },
    setArchived(owner, projectId, archived, operation) {
      return transaction(() => {
        const project = requireProject(owner, projectId);
        const commandDigest = operation && digest({ archived, expectedRevision: operation.expectedRevision });
        if (operation) {
          const previous = get('SELECT command_digest FROM project_lifecycle_requests WHERE project_id = ? AND request_id = ?', projectId, operation.requestId);
          if (previous) {
            if (previous.command_digest !== commandDigest) throw new CommandError(409, 'Request ID already has different inputs');
            return project;
          }
          if (operation.expectedRevision !== project.lifecycle_revision) throw new CommandError(409, 'Project lifecycle state has changed');
        }
        if (isActive(projectId)) throw new CommandError(409, 'Resolve the active run before archiving');
        setArchiveState(project, archived);
        if (operation) run('INSERT INTO project_lifecycle_requests VALUES (?, ?, ?)', projectId, operation.requestId, commandDigest);
        return requireProject(owner, projectId);
      });
    },
    enqueue(owner, projectId, { requestId, sourceBaseVersionId, expectedHeadVersionId, instruction, retryOfRunId, mode }) {
      return transaction(() => {
        const project = requireProject(owner, projectId);
        const requestDigest = digest({ sourceBaseVersionId, expectedHeadVersionId, instruction,
          ...(retryOfRunId ? { retryOfRunId } : {}), ...(mode === 'inspect' ? { mode } : {}) });
        const existing = get('SELECT * FROM runs WHERE project_id = ? AND request_id = ?', projectId, requestId);
        if (existing) {
          if (existing.request_digest !== requestDigest) throw new CommandError(409, 'Request ID already has different inputs');
          return existing;
        }
        if (project.head_version_id !== expectedHeadVersionId) throw new CommandError(409, 'Project head changed');
        if (sourceBaseVersionId && !get('SELECT id FROM versions WHERE id = ? AND project_id = ?', sourceBaseVersionId, projectId)) {
          throw new CommandError(404, 'Base version not found');
        }
        if (mode === 'inspect' && !sourceBaseVersionId) throw new CommandError(409, 'A saved version is required for inspection');
        const original = retryOfRunId ? requireRun(owner, retryOfRunId) : null;
        if (original) {
          if (original.project_id !== projectId || !['failed', 'cancelled'].includes(original.status)) throw new CommandError(409, 'Invalid prior attempt');
          if (get('SELECT 1 FROM read_only_runs WHERE run_id = ?', original.id) && (mode !== 'inspect' || sourceBaseVersionId !== original.source_base_version_id)) {
            throw new CommandError(409, 'A retry must keep the original read-only operation and selected version');
          }
        }
        if (isActive(projectId)) throw new CommandError(409, 'This project already has an active run');
        const ownerActive = get(`SELECT r.id FROM runs r JOIN projects p ON r.project_id = p.id WHERE p.owner_id = ?
          AND r.status IN ('queued','running','waiting_for_user')`, owner);
        const queue = get("SELECT count(*) AS total FROM runs WHERE status = 'queued'");
        if (ownerActive || queue.total >= 10) throw new CommandError(429, 'Run capacity reached');
        const id = randomUUID();
        const previousPlan = original?.plan_json && JSON.parse(original.plan_json);
        const restoreDraft = mode !== 'inspect' && original?.status === 'failed' && previousPlan?.route === 'source' && !previousPlan.transition &&
          original.checkpoint_digest && original.instruction === instruction && original.source_base_version_id === sourceBaseVersionId &&
          original.expected_head_version_id === expectedHeadVersionId;
        const draft = restoreDraft ? builtDraft(original) : null;
        const reclaimedSource = restoreDraft ? draft?.build.sourceDigest ?? original.checkpoint_digest : null;
        run(`INSERT INTO runs(id, project_id, request_id, request_digest, instruction, source_base_version_id,
          expected_head_version_id, status, created_at, plan_json, checkpoint_digest) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
          id, projectId, requestId, requestDigest, instruction, sourceBaseVersionId, expectedHeadVersionId, now(),
          restoreDraft ? original.plan_json : null, reclaimedSource);
        if (mode === 'inspect') run('INSERT INTO read_only_runs (run_id) VALUES (?)', id);
        models.bind(owner, id);
        appendEvent(id, 'run.queued', { ...(retryOfRunId ? { retryOfRunId } : {}), ...(mode === 'inspect' ? { mode } : {}),
          ...(restoreDraft ? { sourceDraftRestored: true } : {}), ...(draft ? { draftOriginRunId: draft.originRunId } : {}) });
        if (restoreDraft) {
          const answers = all('SELECT question_id FROM clarification_answers WHERE run_id = ?', original.id);
          const answered = new Set(answers.map(({ question_id }) => question_id));
          for (const { kind, payload } of runEvents(original.id, 0)) {
            if (['clarification.requested', 'specification.confirmed'].includes(kind) && answered.has(payload.questionId)) {
              appendEvent(id, kind, payload);
            }
          }
          run(`INSERT INTO clarification_answers (run_id, question_id, request_id, answer)
            SELECT ?, question_id, request_id, answer FROM clarification_answers WHERE run_id = ? ORDER BY rowid`, id, original.id);
        }
        return requireRun(owner, id);
      });
    },
    models,
    claim(leaseDuration = 30_000) {
      return transaction(() => {
        if (get("SELECT id FROM runs WHERE status = 'running' AND lease_until > ?", now())) return null;
        const job = get(`SELECT r.*, h.resume_at FROM runs r LEFT JOIN run_queue_holds h ON h.run_id = r.id
          WHERE (status = 'queued' AND (h.resume_at IS NULL OR h.resume_at <= ?)) OR (status = 'running' AND lease_until <= ?)
          ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, created_at LIMIT 1`, now(), now());
        if (!job) return null;
        run("UPDATE runs SET status = 'running', lease_epoch = lease_epoch + 1, lease_until = ? WHERE id = ?",
          now() + leaseDuration, job.id);
        if (job.resume_at !== null) run('DELETE FROM run_queue_holds WHERE run_id = ?', job.id);
        appendEvent(job.id, job.status === 'running' || job.resume_at !== null ? 'run.recovered' : 'run.started');
        return get('SELECT * FROM runs WHERE id = ?', job.id);
      });
    },
    heartbeat(runId, epoch, leaseDuration = 30_000) {
      return run(`UPDATE runs SET lease_until = ? WHERE id = ? AND lease_epoch = ?
        AND status = 'running' AND lease_until > ?`, now() + leaseDuration, runId, epoch, now()).changes === 1;
    },
    event(runId, epoch, kind, payload) {
      return transaction(() => { requireLease(runId, epoch); appendEvent(runId, kind, payload); });
    },
    savePlan(runId, epoch, plan, toolchain) {
      return transaction(() => {
        const job = requireLease(runId, epoch);
        if (plan.transition === 'appspec-to-source') {
          const original = versionManifest(job.source_base_version_id);
          const confirmation = job.question_id && get('SELECT answer FROM clarification_answers WHERE run_id = ? AND question_id = ?', runId, job.question_id);
          if (!original || original.mode === 'source' || job.question_text !== specConversionQuestion || confirmation?.answer.trim() !== '确认转换') {
            throw new CommandError(409, 'The source conversion has no confirmed request for this run');
          }
        }
        const frozen = JSON.stringify(plan.schema === rulePlanSchema ? validateRulePlan(plan) : plan);
        if (job.plan_json !== null && job.plan_json !== frozen) throw new CommandError(409, 'The accepted verification plan is already frozen');
        if (job.plan_json === null) run('UPDATE runs SET plan_json = ? WHERE id = ?', frozen, runId);
        if (toolchain) {
          const manifest = JSON.stringify(jobToolchainInput.parse(toolchain));
          const saved = get('SELECT manifest_json FROM run_toolchains WHERE run_id = ?', runId);
          if (saved && saved.manifest_json !== manifest) throw new CommandError(409, 'The build environment is already frozen');
          if (!saved) run('INSERT INTO run_toolchains(run_id, manifest_json) VALUES (?, ?)', runId, manifest);
        }
      });
    },
    reserve(runId, epoch, item, dailyLimit) {
      return transaction(() => {
        const job = requireLease(runId, epoch);
        if (item === 'build') {
          if (job.used_builds >= initialBuildLimit && job.used_builds >= buildLimit(runEvents(runId, 0))) return false;
          run('UPDATE runs SET used_builds = used_builds + 1 WHERE id = ?', runId);
          return true;
        }
        const { day, runAvailable, dailyAvailable } = modelAllowance(job, dailyLimit);
        if (!runAvailable || !dailyAvailable) return false;
        run('UPDATE runs SET used_model_calls = used_model_calls + 1 WHERE id = ?', runId);
        run(`INSERT INTO daily_budget VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET model_calls = model_calls + 1`, day);
        return true;
      });
    },
    deferForDailyCapacity(runId, epoch, dailyLimit) {
      return transaction(() => {
        const job = requireLease(runId, epoch);
        const { day, runAvailable, dailyAvailable } = modelAllowance(job, dailyLimit);
        if (!runAvailable || dailyAvailable) return false;
        run(`UPDATE runs SET status = 'queued', lease_until = NULL WHERE id = ?`, runId);
        holdForDailyCapacity(runId, day);
        return true;
      });
    },
    continueSourceRun(runId, epoch, startingRevision, dailyLimit, { incompleteAfterModelCalls, verificationGrowthOnly = false, cachedBuildOnly = false } = {}) {
      return transaction(() => {
        const job = requireLease(runId, epoch);
        const plan = job.plan_json && JSON.parse(job.plan_json);
        const { day, runAvailable, dailyAvailable } = modelAllowance(job, dailyLimit);
        if (!plan || (plan.route && plan.route !== 'source') || !job.checkpoint_digest) return false;
        const base = job.source_base_version_id && get('SELECT source_digest FROM versions WHERE id = ?', job.source_base_version_id);
        const project = get('SELECT head_version_id, archived_at FROM projects WHERE id = ?', job.project_id);
        const baseRevision = base?.source_digest ?? digest({});
        const checkpoint = job.checkpoint_digest;
        if (project.archived_at || project.head_version_id !== job.expected_head_version_id) return false;
        const events = runEvents(runId, 0);
        const continuations = events.filter(isContinuation);
        if (!verificationGrowthOnly && (cachedBuildOnly || !runAvailable || !dailyAvailable)) {
          const cached = get('SELECT build_digest FROM run_source_builds WHERE run_id = ? AND source_digest = ?', runId, checkpoint);
          const artifactDigest = cached && objects.get(cached.build_digest).artifactDigest;
          const check = artifactDigest && events.findLast(({ kind, payload }) => kind === 'verification.completed' &&
            payload.artifactDigest === artifactDigest && payload.requirementsDigest === plan.digest);
          if (artifactDigest && (!check || check.payload.status === 'verified') &&
              !continuations.some(({ payload }) => payload.cause === 'verify_cached_build' && payload.checkpointDigest === checkpoint)) {
            run(`UPDATE runs SET status = 'queued', lease_until = NULL WHERE id = ?`, runId);
            appendEvent(runId, 'run.progress', { phase: 'generation', state: 'continuing', cause: 'verify_cached_build', checkpointDigest: checkpoint });
            return true;
          }
        }
        if (cachedBuildOnly || !runAvailable) return false;
        const atBuildLimit = job.used_builds >= buildLimit(events);
        const growth = atBuildLimit && job.used_builds < initialBuildLimit + maxAcceptanceCases - 1 &&
          verificationGrowth(runId, checkpoint, plan, events);
        if (growth) {
          run(`UPDATE runs SET status = 'queued', lease_until = NULL WHERE id = ?`, runId);
          appendEvent(runId, 'run.progress', { phase: 'generation', state: 'continuing', cause: 'verification_growth', checkpointDigest: checkpoint, ...growth });
          if (!dailyAvailable) holdForDailyCapacity(runId, day);
          return true;
        }
        if (verificationGrowthOnly || !dailyAvailable) return false;
        const incomplete = Number.isInteger(incompleteAfterModelCalls);
        if (incomplete) {
          if (checkpoint === baseRevision || job.used_model_calls <= incompleteAfterModelCalls ||
            continuations.some(({ payload }) => payload.cause === 'model_incomplete')) return false;
        } else if (checkpoint === (startingRevision ?? baseRevision) ||
          continuations.some(({ payload }) => payload.checkpointDigest === checkpoint)) return false;
        if (atBuildLimit) {
          const cached = get('SELECT build_digest FROM run_source_builds WHERE run_id = ? AND source_digest = ?', runId, checkpoint);
          if (!cached) return false;
          const { artifactDigest } = objects.get(cached.build_digest);
          const priorVerification = events.findLast(({ kind, payload }) => kind === 'verification.completed' && payload.artifactDigest === artifactDigest);
          if (priorVerification && priorVerification.payload.status !== 'verified') return false;
        }
        run(`UPDATE runs SET status = 'queued', lease_until = NULL WHERE id = ?`, runId);
        appendEvent(runId, 'run.progress', { phase: 'generation', state: 'continuing', checkpointDigest: checkpoint,
          ...(incomplete ? { cause: 'model_incomplete' } : {}) });
        return true;
      });
    },
    saveSourceBuild(runId, epoch, build) {
      return transaction(() => {
        const job = requireLease(runId, epoch);
        const plan = job.plan_json && JSON.parse(job.plan_json);
        const base = job.source_base_version_id && get('SELECT source_digest FROM versions WHERE id = ?', job.source_base_version_id);
        if (!plan || (plan.route && plan.route !== 'source') || build.status !== 'built' ||
          (job.checkpoint_digest ?? base?.source_digest) !== build.sourceDigest || digest(build.artifact) !== build.artifactDigest) {
          throw new CommandError(409, 'Build does not match the current source checkpoint');
        }
        const buildDigest = objects.put(build);
        run(`INSERT INTO run_source_builds VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET
          source_digest = excluded.source_digest, build_digest = excluded.build_digest`, runId, build.sourceDigest, buildDigest);
      });
    },
    toolReceipt(runId, epoch, callId, inputDigest) {
      requireLease(runId, epoch);
      const existing = get('SELECT * FROM tool_receipts WHERE run_id = ? AND call_id = ?', runId, callId);
      if (!existing) return null;
      if (existing.input_digest !== inputDigest) throw new CommandError(409, 'Tool call ID reused with different inputs');
      return JSON.parse(existing.output_json);
    },
    checkpoint(runId, epoch, checkpoint) {
      return writeCheckpoint(runId, epoch, checkpoint);
    },
    checkpointAppSpec(runId, epoch, { spec, requiredRules, previousRevision }) {
      const compiled = compileAppSpec(spec, requiredRules);
      if (compiled.status !== 'compiled') throw new CommandError(409, 'The specification does not compile');
      writeCheckpoint(runId, epoch, { files: compiled.files, revision: compiled.sourceDigest, previousRevision }, compiled.representation);
      return compiled;
    },
    baseline(job) {
      const base = job.source_base_version_id ? get('SELECT * FROM versions WHERE id = ?', job.source_base_version_id) : null;
      const project = get('SELECT * FROM projects WHERE id = ?', job.project_id);
      const sourceDigest = job.checkpoint_digest ?? base?.source_digest;
      const baseRun = base ? get('SELECT plan_json FROM runs WHERE id = ?', base.run_id) : null;
      const previousPlan = baseRun?.plan_json ? JSON.parse(baseRun.plan_json) : undefined;
      const pinned = get('SELECT manifest_json FROM run_toolchains WHERE run_id = ?', job.id);
      const spec = get('SELECT representation_digest FROM run_spec_checkpoints WHERE run_id = ?', job.id);
      const manifest = versionManifest(base?.id);
      const cached = sourceDigest ? get('SELECT build_digest FROM run_source_builds WHERE run_id = ? AND source_digest = ?', job.id, sourceDigest) : null;
      const sourceBuild = cached ? objects.get(cached.build_digest) : undefined;
      const events = job.plan_json ? runEvents(job.id, 0) : [];
      const buildFailure = events.findLast(({ kind, payload }) => kind === 'build.failed' && payload.sourceDigest === sourceDigest)?.payload;
      const verification = sourceBuild && events.findLast(({ kind, payload }) => kind === 'verification.completed' &&
        payload.artifactDigest === sourceBuild.artifactDigest)?.payload;
      const recentFailures = events.filter(({ kind }) => kind === 'workspace.rejected').slice(-3).map(({ payload }) => payload);
      return {
        files: sourceDigest ? objects.get(sourceDigest) : {},
        readBaseArtifact: base ? () => ({ artifact: objects.get(base.artifact_digest), artifactDigest: base.artifact_digest }) : undefined,
        readOnly: Boolean(get('SELECT 1 FROM read_only_runs WHERE run_id = ?', job.id)),
        specCheckpoint: spec ? objects.get(spec.representation_digest) : undefined,
        baseRepresentation: manifest && manifest.mode !== 'source' ? { ...objects.get(manifest.representationDigest), manifest } : undefined,
        previousPlan,
        previousExport: previousPlan ? plannedPptxExport(previousPlan) : undefined,
        project: { title: project.title, archived: Boolean(project.archived_at), headVersionId: project.head_version_id,
          selectedVersionId: base?.id, verifiedCases: base ? objects.get(base.report_digest).results.map(({ id, title, passed }) => ({ id, title, passed })) : [] },
        plan: job.plan_json ? JSON.parse(job.plan_json) : undefined,
        sourceDraftRestored: events.some(({ kind, payload }) => kind === 'run.queued' && payload.sourceDraftRestored),
        sourceBuildLimit: Math.max(0, buildLimit(events) - job.used_builds),
        sourceBuild,
        sourceVerification: verification,
        retryEvidence: { buildFailure, verification, recentFailures },
        toolchain: pinned ? JSON.parse(pinned.manifest_json) : undefined };
    },
    requestClarification(runId, epoch, question, approvalPlan, { suggestion, draft } = {}) {
      return transaction(() => {
        const job = requireLease(runId, epoch);
        if (draft && (approvalPlan || job.plan_json)) throw new CommandError(409, 'The run is not available for a new specification draft');
        const id = randomUUID();
        run(`UPDATE runs SET question_id = ?, question_text = ?, status = 'waiting_for_user', lease_until = NULL
          WHERE id = ?`, id, question, runId);
        const approvalPlanDigest = approvalPlan ? objects.put(approvalPlan) : undefined;
        appendEvent(runId, 'clarification.requested', { questionId: id, question, approvalPlanDigest,
          approvalRequirementsDigest: approvalPlan?.digest,
          ...(suggestion ? { suggestion } : {}), ...(draft ? { draft: specDraftInput.parse(draft) } : {}) });
      });
    },
    answerRequest(owner, runId, questionId, requestId) {
      requireRun(owner, runId);
      const exactRequest = get('SELECT question_id, answer FROM clarification_answers WHERE run_id = ? AND request_id = ?', runId, requestId);
      if (exactRequest?.question_id === questionId) return { state: 'accepted', answerSha256: digest(exactRequest.answer) };
      if (exactRequest) return { state: 'request-conflict' };
      return { state: get('SELECT 1 FROM clarification_answers WHERE run_id = ? AND question_id = ?', runId, questionId) ? 'answered-elsewhere' : 'not-observed' };
    },
    answer(owner, runId, { questionId, requestId, answer }) {
      return transaction(() => {
        const job = requireRun(owner, runId);
        const existing = get('SELECT * FROM clarification_answers WHERE run_id = ? AND (question_id = ? OR request_id = ?) ORDER BY (request_id = ?) DESC LIMIT 1', runId, questionId, requestId, requestId);
        if (existing) {
          if (existing.question_id !== questionId || existing.answer !== answer || existing.request_id !== requestId) {
            throw new CommandError(409, 'Question already answered');
          }
          return job;
        }
        if (job.status !== 'waiting_for_user' || job.question_id !== questionId) throw new CommandError(409, 'No matching question is pending');
        const confirmation = readDraftConfirmation(answer);
        if (confirmation && !clarification(runId, questionId)?.draft) throw new CommandError(409, 'No matching specification draft is pending');
        if (confirmation?.status === 'invalid') throw new CommandError(400, 'Specification draft confirmation is incomplete');
        run('INSERT INTO clarification_answers VALUES (?, ?, ?, ?)', runId, questionId, requestId, answer);
        run("UPDATE runs SET status = 'queued', answer_text = ? WHERE id = ?", answer, runId);
        appendEvent(runId, 'clarification.received', { questionId });
        if (confirmation) appendEvent(runId, 'specification.confirmed', { questionId, confirmationDigest: digest(answer) });
        return requireRun(owner, runId);
      });
    },
    answers(runId) {
      const questions = new Map(runEvents(runId, 0).filter(({ kind }) => kind === 'clarification.requested')
        .map(({ payload }) => [payload.questionId, payload]));
      return all('SELECT question_id, answer FROM clarification_answers WHERE run_id = ? ORDER BY rowid', runId)
        .map((answer) => {
          const recorded = questions.get(answer.question_id);
          return { ...answer, question: recorded?.question,
            approvalPlan: recorded?.approvalPlanDigest ? objects.get(recorded.approvalPlanDigest) : undefined,
            ...(recorded?.draft ? { draft: recorded.draft, confirmedDraft: readDraftConfirmation(answer.answer)?.draft } : {}) };
        });
    },
    cancel(owner, runId, requestId) {
      return transaction(() => {
        const job = requireRun(owner, runId);
        if (['queued', 'running', 'waiting_for_user'].includes(job.status)) {
          run('DELETE FROM run_queue_holds WHERE run_id = ?', runId);
          run("UPDATE runs SET status = 'cancelled', lease_until = NULL WHERE id = ?", runId);
          appendEvent(runId, 'run.cancelled', requestId ? { requestId } : {});
        }
        return requireRun(owner, runId);
      });
    },
    fail(runId, epoch, reason, code = 'internal_error', missingCapabilities) {
      return transaction(() => {
        requireLease(runId, epoch);
        run("UPDATE runs SET status = 'failed', lease_until = NULL WHERE id = ?", runId);
        appendEvent(runId, 'run.failed', { reason, code, ...(missingCapabilities?.length ? { missingCapabilities } : {}) });
      });
    },
    finishWithoutVersion(runId, epoch, result) {
      return transaction(() => {
        const job = requireLease(runId, epoch);
        if (result.status === 'lifecycle') {
          if (get('SELECT 1 FROM read_only_runs WHERE run_id = ?', runId)) throw new CommandError(409, 'A read-only run cannot change the project');
          const project = get('SELECT * FROM projects WHERE id = ?', job.project_id);
          setArchiveState(project, result.command === 'archive');
          appendEvent(runId, 'project.lifecycle', { archived: result.command === 'archive' });
        } else {
          appendEvent(runId, 'project.inspected', { summary: result.summary, versionId: job.source_base_version_id });
        }
        run("UPDATE runs SET status = 'succeeded', lease_until = NULL WHERE id = ?", runId);
      });
    },
    commit(runId, epoch, { files, build, plan, verification, summary, toolchain }) {
      const rulePlan = plan.schema === rulePlanSchema ? validateRulePlan(plan) : null;
      if (build.status !== 'built' || verification.status !== 'verified' ||
          verification.artifactDigest !== build.artifactDigest || verification.requirementsDigest !== plan.digest ||
          verification.results.length !== plan.cases.length || !plan.cases.every(({ id, ruleId }) => verification.results.some(
            (result) => result.id === id && result.passed && (!rulePlan || result.ruleId === ruleId)))) {
        throw new CommandError(409, 'Verification does not match the candidate or required coverage');
      }
      if (verification.verifier === previewVerifier && !previewReceiptMatches(build.artifact, verification.preview)) {
        throw new CommandError(409, 'Verification does not match the preview entry');
      }
      if (digest(plannedPptxExport(plan) ?? null) !== digest(approvedPptxExport(build.artifact) ?? null) ||
          (plan.delivery === 'pptx' && verification.verifier !== previewVerifier)) {
        throw new CommandError(409, 'Verification does not match the delivery capability');
      }
      const sourceDigest = objects.put(files, build.sourceDigest);
      const artifactDigest = objects.put(build.artifact, build.artifactDigest);
      const reportDigest = objects.put(verification);
      return transaction(() => {
        const existing = get('SELECT * FROM versions WHERE run_id = ?', runId);
        if (existing) return existing;
        const job = requireLease(runId, epoch);
        if (get('SELECT 1 FROM read_only_runs WHERE run_id = ?', runId)) throw new CommandError(409, 'A read-only run cannot commit a version');
        const project = get('SELECT * FROM projects WHERE id = ?', job.project_id);
        const savedPlan = job.plan_json && JSON.parse(job.plan_json);
        const pinned = get('SELECT manifest_json FROM run_toolchains WHERE run_id = ?', runId);
        const spec = get('SELECT * FROM run_spec_checkpoints WHERE run_id = ?', runId);
        const receipt = toolchain && JSON.stringify(jobToolchainInput.parse(toolchain));
        if ((pinned?.manifest_json ?? null) !== (receipt ?? null)) throw new CommandError(409, 'Build environment does not match the frozen run');
        if (project.archived_at || project.head_version_id !== job.expected_head_version_id ||
            job.checkpoint_digest !== sourceDigest || savedPlan?.digest !== plan.digest ||
            (Boolean(rulePlan) !== (savedPlan?.schema === rulePlanSchema)) ||
            (rulePlan && JSON.stringify(rulePlan) !== job.plan_json)) {
          throw new CommandError(409, 'Project head, workspace or plan changed');
        }
        const id = randomUUID();
        if ((rulePlan?.route === 'appspec' || rulePlan?.route === 'extension') && !spec) throw new CommandError(409, 'The candidate is missing its specification');
        if (rulePlan?.route && (!pinned || verification.verifier !== previewVerifier)) throw new CommandError(409, 'The candidate is missing its pinned browser proof');
        if (spec && (spec.source_digest !== sourceDigest || !rulePlan || !pinned || verification.verifier !== previewVerifier)) {
          throw new CommandError(409, 'A specification version requires its compiled source and matching browser proof');
        }
        run('INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', id, project.id, runId,
          job.source_base_version_id, sourceDigest, artifactDigest, build.configDigest, reportDigest, plan.digest, String(summary ?? '').slice(0, 2000), now());
        if (spec || (rulePlan?.route === 'source' && pinned && verification.verifier === previewVerifier)) {
          const manifest = {
            schema: 'version-build/v1', mode: spec ? (plan.route === 'extension' ? 'extension' : 'appspec') : 'source',
            representationDigest: spec?.representation_digest ?? sourceDigest, toolchain,
            run: { id: runId, sourceBaseVersionId: job.source_base_version_id, expectedHeadVersionId: job.expected_head_version_id, planDigest: plan.digest },
            build: { sourceDigest, artifactDigest, configDigest: build.configDigest, reportDigest, entryDigest: verification.preview.entryDigest },
          };
          run('INSERT INTO version_build_manifests (version_id, manifest_digest) VALUES (?, ?)', id, objects.put(manifest));
        }
        run('UPDATE projects SET head_version_id = ? WHERE id = ?', id, project.id);
        run("UPDATE runs SET status = 'succeeded', lease_until = NULL WHERE id = ?", runId);
        appendEvent(runId, 'version.committed', { versionId: id, artifactDigest });
        appendEvent(runId, 'run.progress', { phase: 'delivery', state: 'completed' });
        return get('SELECT * FROM versions WHERE id = ?', id);
      });
    },
  };
}

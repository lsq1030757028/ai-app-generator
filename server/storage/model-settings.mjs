import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const defaultDeepSeekModel = 'deepseek-flash';
const checkedFor = 20_000;
const coolingFor = 60_000;
const poolLimit = 12;

export function createModelSettings({ directory, get, all, run, now, CommandError }) {
  let vaultKey;

  function key() {
    if (vaultKey) return vaultKey;
    const name = join(directory, 'model-vault.key');
    try {
      vaultKey = readFileSync(name);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const temporary = join(directory, `.model-vault-${randomUUID()}`);
      writeFileSync(temporary, randomBytes(32), { flag: 'wx', mode: 0o600, flush: true });
      try {
        linkSync(temporary, name);
      } catch (linkError) {
        if (linkError.code !== 'EEXIST') throw linkError;
      } finally {
        unlinkSync(temporary);
      }
      vaultKey = readFileSync(name);
    }
    if (vaultKey.length !== 32) {
      vaultKey = undefined;
      throw new Error('The local model vault key is invalid');
    }
    return vaultKey;
  }

  function seal(owner, id, secret) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(), iv);
    cipher.setAAD(Buffer.from(`${owner}:${id}`));
    return Buffer.concat([iv, cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  }

  function unseal(row) {
    const bytes = Buffer.from(row.secret);
    const cipher = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`${row.owner_id}:${row.id}`));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('utf8');
  }

  const rows = (owner) => all('SELECT * FROM model_credentials WHERE owner_id=? ORDER BY created_at,id', owner);
  const settings = (owner) => get('SELECT credential_id,model FROM model_preferences WHERE owner_id=?', owner);
  const active = (owner) => Boolean(get('SELECT 1 FROM sessions WHERE id=? AND expires_at>?', owner, now()));
  const rowsFor = (owner, model) => rows(owner).filter((entry) =>
    (entry.status === 'ready' || (entry.status === 'limited' && now() - entry.checked_at >= coolingFor)) &&
    JSON.parse(entry.models_json).some(({ id }) => id === model));
  const requireKey = (owner, id) => {
    const row = get('SELECT * FROM model_credentials WHERE owner_id=? AND id=?', owner, id);
    if (!row) throw new CommandError(404, '找不到这个 Key。');
    return row;
  };

  return {
    hasUsableDefault(owner) {
      const preference = settings(owner);
      return Boolean(preference?.credential_id && rowsFor(owner, preference.model).length);
    },
    purgeExpired() {
      return run('DELETE FROM model_credentials WHERE owner_id IN (SELECT id FROM sessions WHERE expires_at<=?)', now()).changes;
    },
    view(owner, environment) {
      const selection = settings(owner);
      return {
        keys: rows(owner).map(({ id, label, status, checked_at, check_started_at, models_json }) => ({
          id, label, status: check_started_at !== null && now() - check_started_at < checkedFor ? 'checking' : status,
          checkedAt: checked_at, models: JSON.parse(models_json),
        })),
        selection: selection ? { credentialId: selection.credential_id, model: selection.model }
          : environment ? { credentialId: null, model: defaultDeepSeekModel } : null,
        environmentModels: environment ? [{ id: defaultDeepSeekModel, name: 'DeepSeek Flash' }] : [],
      };
    },
    add(owner, label, secret) {
      const id = randomUUID();
      const encrypted = seal(owner, id, secret);
      const result = run(`INSERT INTO model_credentials (id,owner_id,label,secret,created_at)
        SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM model_credentials WHERE owner_id=?) < ?`,
      id, owner, label, encrypted, now(), owner, poolLimit);
      if (!result.changes) throw new CommandError(409, '每个工作台最多保存 12 个 Key。');
      return id;
    },
    startCheck(owner, id) {
      const row = requireKey(owner, id);
      const secret = unseal(row);
      const checkId = randomUUID();
      const applied = run(`UPDATE model_credentials SET check_id=?,check_started_at=?
        WHERE id=? AND owner_id=? AND (check_started_at IS NULL OR check_started_at<=?)`,
      checkId, now(), id, owner, now() - checkedFor);
      if (!applied.changes) throw new CommandError(409, '这个 Key 正在检测，请稍后刷新。');
      return { checkId, secret };
    },
    finishCheck(owner, id, checkId, { status, models }) {
      run(`UPDATE model_credentials SET status=?,checked_at=?,models_json=COALESCE(?,models_json),
        check_id=NULL,check_started_at=NULL WHERE id=? AND owner_id=? AND check_id=?`,
      status, now(), models ? JSON.stringify(models) : null, id, owner, checkId);
    },
    select(owner, credentialId, model, environment) {
      if (credentialId === null ? !environment || model !== defaultDeepSeekModel :
        !rowsFor(owner, model).some(({ id }) => id === credentialId)) {
        throw new CommandError(409, '请先检测 Key，再选择它支持的模型。');
      }
      run(`INSERT INTO model_preferences (owner_id,credential_id,model) VALUES (?,?,?)
        ON CONFLICT(owner_id) DO UPDATE SET credential_id=excluded.credential_id,model=excluded.model`, owner, credentialId, model);
    },
    remove(owner, id) {
      requireKey(owner, id);
      run('DELETE FROM model_credentials WHERE id=? AND owner_id=?', id, owner);
    },
    bind(owner, runId) {
      const preference = settings(owner);
      if (preference) {
        run('INSERT INTO run_model_preferences (run_id,model,credential_id,managed) VALUES (?,?,?,?)',
          runId, preference.model, preference.credential_id, Number(preference.credential_id !== null));
      }
    },
    runModel(runId) {
      const binding = get(`SELECT b.*, p.owner_id FROM run_model_preferences b JOIN runs r ON r.id=b.run_id
        JOIN projects p ON p.id=r.project_id WHERE b.run_id=?`, runId);
      if (!binding?.managed) return undefined;
      const candidates = (active(binding.owner_id) ? rowsFor(binding.owner_id, binding.model) : []).sort((a, b) =>
        Number(b.id === binding.credential_id) - Number(a.id === binding.credential_id));
      return {
        model: binding.model,
        credentials: candidates.map((row) => ({ id: row.id, apiKey: unseal(row) })),
        available(id) {
          return active(binding.owner_id) && rowsFor(binding.owner_id, binding.model).some((row) => row.id === id);
        },
        mark(id, status) {
          run(`UPDATE model_credentials SET status=?,checked_at=? WHERE id=? AND owner_id=?
            AND (check_started_at IS NULL OR check_started_at<=?)`, status, now(), id, binding.owner_id, now() - checkedFor);
        },
      };
    },
  };
}

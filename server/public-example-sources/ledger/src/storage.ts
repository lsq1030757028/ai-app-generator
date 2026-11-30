import { Entry, Kind } from './types'

const KEY = 'family-ledger-entries'

export interface StoredState {
  entries: Entry[]
  nextSeq: number
}

function normalize(raw: unknown): StoredState {
  const list = Array.isArray(raw) ? raw : []
  const entries: Entry[] = []
  list.forEach((item: unknown) => {
    if (!item || typeof item !== 'object') return
    const e = item as Partial<Entry>
    if (
      typeof e.id !== 'string' ||
      typeof e.date !== 'string' ||
      typeof e.amount !== 'number' ||
      Number.isNaN(e.amount) ||
      typeof e.category !== 'string' ||
      (e.kind !== '收入' && e.kind !== '支出')
    ) {
      return
    }
    entries.push({
      id: e.id,
      seq: typeof e.seq === 'number' ? e.seq : entries.length,
      date: e.date,
      amount: e.amount,
      category: e.category,
      note: typeof e.note === 'string' ? e.note : '',
      kind: e.kind as Kind,
      createdAt: typeof e.createdAt === 'number' ? e.createdAt : entries.length + 1,
    })
  })
  const usedSeqs = new Set(entries.map((e) => e.seq))
  let maxSeq = entries.length ? Math.max(...entries.map((e) => e.seq)) : -1
  let nextSeq = maxSeq + 1
  entries.forEach((e) => {
    if (usedSeqs.has(e.seq)) {
      usedSeqs.delete(e.seq)
    }
  })
  while (usedSeqs.has(nextSeq)) nextSeq += 1
  return { entries, nextSeq }
}

export function loadState(): StoredState {
  try {
    const raw = window.localStorage.getItem(KEY)
    if (!raw) return { entries: [], nextSeq: 0 }
    return normalize(JSON.parse(raw))
  } catch {
    return { entries: [], nextSeq: 0 }
  }
}

export function saveState(state: StoredState) {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    /* ignore quota errors */
  }
}

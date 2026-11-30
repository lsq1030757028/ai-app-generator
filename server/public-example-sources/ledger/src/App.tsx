import { useEffect, useMemo, useState } from 'react'
import EntryForm from './components/EntryForm'
import Summary from './components/Summary'
import CategoryShare from './components/CategoryShare'
import EntryList, { ALL } from './components/EntryList'
import { loadState, saveState } from './storage'
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, Entry, EntryInput, Kind } from './types'

export default function App() {
  const [initial] = useState(() => loadState())
  const [entries, setEntries] = useState<Entry[]>(initial.entries)
  const [nextSeq, setNextSeq] = useState<number>(initial.nextSeq)
  const [monthFilter, setMonthFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState(ALL)
  const [editingId, setEditingId] = useState<string | null>(null)

  useEffect(() => {
    saveState({ entries, nextSeq })
  }, [entries, nextSeq])

  const months = useMemo(() => {
    const set = new Set<string>()
    entries.forEach((e) => {
      const m = (e.date || '').slice(0, 7)
      if (m.length === 7) set.add(m)
    })
    return Array.from(set).sort()
  }, [entries])

  const allCategories = useMemo(() => {
    const base = [...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES]
    entries.forEach((e) => {
      if (e.category && !base.includes(e.category)) base.push(e.category)
    })
    return Array.from(new Set(base))
  }, [entries])

  const monthEntries = useMemo(
    () =>
      monthFilter ? entries.filter((e) => e.date.slice(0, 7) === monthFilter) : entries,
    [entries, monthFilter],
  )

  const income = useMemo(
    () => monthEntries.filter((e) => e.kind === '收入').reduce((s, e) => s + e.amount, 0),
    [monthEntries],
  )
  const expense = useMemo(
    () => monthEntries.filter((e) => e.kind === '支出').reduce((s, e) => s + e.amount, 0),
    [monthEntries],
  )

  const shares = useMemo(() => {
    const map = new Map<string, number>()
    monthEntries
      .filter((e) => e.kind === '支出')
      .forEach((e) => map.set(e.category, (map.get(e.category) ?? 0) + e.amount))
    return Array.from(map.entries())
      .map(([category, amount]) => ({
        category,
        amount,
        percent: expense > 0 ? (amount / expense) * 100 : 0,
      }))
      .sort((a, b) => b.amount - a.amount)
  }, [monthEntries, expense])

  const visibleEntries = useMemo(
    () =>
      monthEntries
        .filter((e) => categoryFilter === ALL || e.category === categoryFilter)
        .slice()
        .sort((a, b) =>
          a.date === b.date ? b.createdAt - a.createdAt : a.date < b.date ? 1 : -1,
        ),
    [monthEntries, categoryFilter],
  )

  const editingEntry = entries.find((e) => e.id === editingId) ?? null

  function addEntry(input: EntryInput) {
    setEntries((prev) => [
      ...prev,
      {
        id: `e${nextSeq}-${Date.now()}`,
        seq: nextSeq,
        date: input.date,
        amount: input.amount,
        category: input.category,
        note: input.note,
        kind: input.kind as Kind,
        createdAt:
          (prev.length ? Math.max(...prev.map((p) => p.createdAt)) : 0) + 1,
      },
    ])
    setNextSeq((n) => n + 1)
  }

  function updateEntry(id: string, input: EntryInput) {
    setEntries((prev) =>
      prev.map((e) =>
        e.id === id
          ? {
              ...e,
              date: input.date,
              amount: input.amount,
              category: input.category,
              note: input.note,
              kind: input.kind as Kind,
            }
          : e,
      ),
    )
    setEditingId(null)
  }

  function deleteEntry(id: string) {
    setEntries((prev) => prev.filter((e) => e.id !== id))
    if (editingId === id) setEditingId(null)
  }

  return (
    <div className="app">
      <header className="app-header">
        <div>
          <h1>家庭记账本</h1>
          <p className="subtitle">记录每一笔家庭收支，按月汇总与分类占比一目了然</p>
        </div>
        <div className="count-badge">
          <span className="count-value" data-testid="entry-count">
            {entries.length} 笔账目
          </span>
        </div>
      </header>

      <div className="layout">
        <div className="column">
          <EntryForm
            key={editingEntry ? editingEntry.id : 'new'}
            editing={editingEntry}
            onSubmit={
              editingEntry ? (input) => updateEntry(editingEntry.id, input) : addEntry
            }
            onCancel={() => setEditingId(null)}
          />
          <Summary income={income} expense={expense} activeMonth={monthFilter} />
          <CategoryShare shares={shares} />
        </div>
        <div className="column">
          <EntryList
            entries={visibleEntries}
            totalCount={entries.length}
            months={months}
            allCategories={allCategories}
            monthFilter={monthFilter}
            categoryFilter={categoryFilter}
            onMonthChange={setMonthFilter}
            onCategoryChange={setCategoryFilter}
            onEdit={setEditingId}
            onDelete={deleteEntry}
          />
        </div>
      </div>
    </div>
  )
}

import { useState } from 'react'
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, Entry, EntryInput, Kind } from '../types'

interface Props {
  editing: Entry | null
  onSubmit: (input: EntryInput) => void
  onCancel: () => void
}

function today() {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export default function EntryForm({ editing, onSubmit, onCancel }: Props) {
  const [date, setDate] = useState(editing?.date ?? today())
  const [amount, setAmount] = useState(editing ? String(editing.amount) : '')
  const [category, setCategory] = useState<string>(editing?.category ?? '')
  const [note, setNote] = useState(editing?.note ?? '')
  const [kind, setKind] = useState<Kind>(editing?.kind ?? '支出')
  const [error, setError] = useState('')

  const categories = [...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES]

  function handleSubmit() {
    if (!date) {
      setError('请选择日期')
      return
    }
    const value = Number(amount)
    if (!amount.trim() || !isFinite(value) || value <= 0) {
      setError('请输入大于 0 的金额')
      return
    }
    if (!category) {
      setError('请选择分类')
      return
    }
    setError('')
    onSubmit({ date, amount: Math.round(value * 100) / 100, category, note: note.trim(), kind })
    if (!editing) {
      setAmount('')
      setNote('')
    }
  }

  return (
    <section className="card form-card">
      <div className="card-head">
        <h2>{editing ? '编辑账目' : '添加账目'}</h2>
        {editing && <span className="tag">正在编辑</span>}
      </div>
      <div className="form-grid">
        <label className="field">
          <span>日期</span>
          <input
            name="date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label className="field">
          <span>金额</span>
          <input
            name="amount"
            type="number"
            min="0"
            step="0.01"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSubmit()
            }}
          />
        </label>
        <label className="field">
          <span>分类</span>
          <select
            name="category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">请选择分类</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>备注</span>
          <input
            name="note"
            type="text"
            placeholder="例如：超市采购"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSubmit()
            }}
          />
        </label>
        <label className="field">
          <span>类型</span>
          <select name="kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="支出">支出</option>
            <option value="收入">收入</option>
          </select>
        </label>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        <button type="button" className="btn primary" onClick={handleSubmit}>
          {editing ? '保存修改' : '添加账目'}
        </button>
        {editing && (
          <button type="button" className="btn ghost" onClick={onCancel}>
            取消编辑
          </button>
        )}
      </div>
    </section>
  )
}

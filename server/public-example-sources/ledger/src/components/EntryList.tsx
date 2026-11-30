import { Entry } from '../types'

export const ALL = '全部'

interface Props {
  entries: Entry[]
  totalCount: number
  months: string[]
  allCategories: string[]
  monthFilter: string
  categoryFilter: string
  onMonthChange: (v: string) => void
  onCategoryChange: (v: string) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}

export default function EntryList({
  entries,
  totalCount,
  months,
  allCategories,
  monthFilter,
  categoryFilter,
  onMonthChange,
  onCategoryChange,
  onEdit,
  onDelete,
}: Props) {
  return (
    <section className="card list-card">
      <div className="card-head">
        <h2>账目明细</h2>
        <span className="tag">共 {totalCount} 笔</span>
      </div>
      <div className="filters">
        <label className="field">
          <span>筛选月份</span>
          <select
            id="filter-month"
            name="monthFilter"
            value={monthFilter}
            onChange={(e) => onMonthChange(e.target.value)}
          >
            <option value="">全部月份</option>
            {months.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>筛选分类</span>
          <select
            id="filter-category"
            name="categoryFilter"
            value={categoryFilter}
            onChange={(e) => onCategoryChange(e.target.value)}
          >
            <option value={ALL}>全部分类</option>
            {allCategories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
      </div>
      {entries.length === 0 ? (
        <p className="empty-hint">暂无匹配账目，试试调整筛选条件或添加新的账目。</p>
      ) : (
        <table className="entry-table">
          <thead>
            <tr>
              <th>日期</th>
              <th>分类</th>
              <th>备注</th>
              <th className="num">金额</th>
              <th className="ops">操作</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id} data-testid={`entry-row-${e.seq}`}>
                <td className="nowrap">{e.date}</td>
                <td>
                  <span className={`kind-chip ${e.kind === '收入' ? 'in' : 'out'}`}>
                    {e.kind}
                  </span>
                  <span className="category-text">{e.category}</span>
                </td>
                <td className="note-cell">{e.note || '—'}</td>
                <td className={`num amount-cell ${e.kind === '收入' ? 'in' : 'out'}`}>
                  <span className="sign">{e.kind === '收入' ? '+' : '-'}</span>
                  <span className="amount-text" data-testid={`entry-amount-${e.seq}`}>
                    {e.amount.toFixed(2)}
                  </span>
                </td>
                <td className="ops">
                  <button
                    type="button"
                    className="btn small"
                    data-testid={`edit-entry-${e.seq}`}
                    onClick={() => onEdit(e.id)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn small danger"
                    data-testid={`delete-entry-${e.seq}`}
                    onClick={() => onDelete(e.id)}
                  >
                    删除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

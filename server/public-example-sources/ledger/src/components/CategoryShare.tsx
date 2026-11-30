interface Share {
  category: string
  amount: number
  percent: number
}

interface Props {
  shares: Share[]
}

const COLORS = [
  '#f97316',
  '#0ea5e9',
  '#8b5cf6',
  '#10b981',
  '#ef4444',
  '#eab308',
  '#ec4899',
  '#14b8a6',
]

export default function CategoryShare({ shares }: Props) {
  return (
    <section className="card share-card" data-testid="category-share">
      <div className="card-head">
        <h2>分类占比</h2>
        <span className="tag">按支出计算</span>
      </div>
      {shares.length === 0 ? (
        <p className="empty-hint">暂无支出，添加支出后即可查看分类占比</p>
      ) : (
        <>
          <div className="share-bar">
            {shares.map((s, i) => (
              <span
                key={s.category}
                className="share-segment"
                style={{ width: `${s.percent}%`, background: COLORS[i % COLORS.length] }}
                title={`${s.category} ${s.percent.toFixed(2)}%`}
              />
            ))}
          </div>
          <ul className="share-list">
            {shares.map((s, i) => (
              <li key={s.category} className="share-row">
                <span
                  className="share-dot"
                  style={{ background: COLORS[i % COLORS.length] }}
                />
                <span className="share-name">{s.category}</span>
                <span className="share-amount">{s.amount.toFixed(2)} 元</span>
                <span className="share-percent" data-testid={`share-${s.category}`}>
                  {s.percent.toFixed(2)}%
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

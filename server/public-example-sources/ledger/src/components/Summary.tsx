interface Props {
  income: number
  expense: number
  activeMonth: string
}

export function money(n: number) {
  return `${n.toFixed(2)} 元`
}

export default function Summary({ income, expense, activeMonth }: Props) {
  const balance = income - expense
  return (
    <section className="card summary-card">
      <div className="card-head">
        <h2>月度收支汇总</h2>
        <span className="tag">{activeMonth ? `${activeMonth} 月` : '全部月份'}</span>
      </div>
      <div className="summary-grid">
        <div className="summary-item income">
          <span className="summary-label">收入</span>
          <span className="summary-value" data-testid="monthly-income">
            {money(income)}
          </span>
        </div>
        <div className="summary-item expense">
          <span className="summary-label">支出</span>
          <span className="summary-value" data-testid="monthly-expense">
            {money(expense)}
          </span>
        </div>
        <div className={`summary-item balance ${balance < 0 ? 'negative' : ''}`}>
          <span className="summary-label">结余</span>
          <span className="summary-value" data-testid="monthly-balance">
            {money(balance)}
          </span>
        </div>
      </div>
    </section>
  )
}

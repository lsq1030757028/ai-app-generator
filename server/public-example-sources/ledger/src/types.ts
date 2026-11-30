export type Kind = '收入' | '支出'

export interface Entry {
  id: string
  /** 稳定且唯一的序号，创建时分配，用于测试/控件 ID */
  seq: number
  date: string
  amount: number
  category: string
  note: string
  kind: Kind
  createdAt: number
}

export interface EntryInput {
  date: string
  amount: number
  category: string
  note: string
  kind: Kind
}

export const EXPENSE_CATEGORIES = ['餐饮', '交通', '房租', '日用', '娱乐', '医疗', '教育', '其他']
export const INCOME_CATEGORIES = ['工资', '奖金', '投资', '其他收入']

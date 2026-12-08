import type { EntryRow } from '@/data/types'

export const MODULE = 'supplement'
export const ENTITY = '差额补报单'
export const NAME = '差额补报'
export const OPERATION_TERM = '提交补报'
export const FIELDS = ["补报编号", "日报日期", "关联日报", "仪表编号", "关联换表凭据", "凭据指纹", "原结算耗量", "修正耗量", "差额", "补报原因", "值班员", "提交时刻", "补报状态", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["补报编号", "日报日期", "仪表编号", "关联换表凭据", "差额"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = { "提交补报": "待确认", "提交确认": "已确认", "撤回记录": "已撤回" }

export function validate(values: Record<string, string>): string[] {
  const missing = REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
  if (values['差额']?.trim() && !Number.isFinite(Number(String(values['差额']).trim()))) {
    missing.push('差额必须是数字（扣回为负、补增为正）')
  }
  return missing
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length])),
  }
}

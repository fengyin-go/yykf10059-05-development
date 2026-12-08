import type { EntryRow } from '@/data/types'

export const MODULE = 'rollover'
export const ENTITY = '表盘回绕登记'
export const NAME = '回绕登记'
export const OPERATION_TERM = '登记回绕'
export const FIELDS = ["回绕编号", "仪表编号", "表计型号", "表盘上限", "回绕前底数", "回绕后底数", "回绕时刻", "班次", "登记人", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["回绕编号", "仪表编号", "表计型号", "回绕前底数", "回绕后底数", "回绕时刻"]
export const STATUS_ORDER = ["待确认", "已登记", "已撤销"]
export const ACTION_RULES: Record<string, string> = { "登记回绕": "已登记", "撤销回绕": "已撤销" }

export function validate(values: Record<string, string>): string[] {
  const missing = REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
  for (const field of ['回绕前底数', '回绕后底数', '表盘上限']) {
    const raw = values[field]?.trim()
    if (raw && !Number.isFinite(Number(raw.replace(/[,\s]/g, '')))) {
      missing.push(`${field}必须是数字读数`)
    }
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

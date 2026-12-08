import type { EntryRow } from '@/data/types'

export const MODULE = 'meterchange'
export const ENTITY = '手机换表凭据'
export const NAME = '换表登记'
export const OPERATION_TERM = '核准换表凭据'
export const FIELDS = ["凭据编号", "仪表编号", "旧表型号", "旧表表盘上限", "拆表底数", "拆表时刻", "新表型号", "新表表盘上限", "新表底数", "装表时刻", "抄表员", "来源手机", "到达时刻", "凭据指纹", "结算状态", "已扣差额", "补报编号", "核准人", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["凭据编号", "仪表编号", "旧表型号", "拆表底数", "拆表时刻", "新表型号", "新表底数", "装表时刻"]
export const STATUS_ORDER = ["待核准", "已核准", "已驳回"]
export const ACTION_RULES: Record<string, string> = { "核准换表凭据": "已核准", "驳回凭据": "已驳回" }

export function validate(values: Record<string, string>): string[] {
  const missing = REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
  const numericFields: Array<[string, string]> = [
    ['拆表底数', '拆表底数'],
    ['新表底数', '新表底数'],
    ['旧表表盘上限', '旧表表盘上限'],
    ['新表表盘上限', '新表表盘上限'],
  ]
  for (const [field, label] of numericFields) {
    const raw = values[field]?.trim()
    if (raw && !Number.isFinite(Number(raw.replace(/[,\s]/g, '')))) {
      missing.push(`${label}必须是数字读数（可带前导零，如 0003）`)
    }
  }
  if (values['拆表时刻'] && values['装表时刻'] && values['装表时刻'] < values['拆表时刻']) {
    missing.push('装表时刻不能早于拆表时刻')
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

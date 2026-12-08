import type { EntryRow } from '@/data/types'

export const MODULE = 'metermodel'
export const ENTITY = '表计型号折算规则'
export const NAME = '表计型号'
export const OPERATION_TERM = '核准折算规则'
export const FIELDS = ["型号编号", "型号名称", "表计位数", "表盘上限", "核算模数", "折算系数", "计量单位", "核准状态", "核准人", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["型号编号", "型号名称", "表盘上限"]
export const STATUS_ORDER = ["待核准", "已核准", "已驳回"]
export const ACTION_RULES: Record<string, string> = { "核准折算规则": "已核准", "驳回规则": "已驳回" }

export function validate(values: Record<string, string>): string[] {
  const missing = REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
  const cap = Number(String(values['表盘上限'] ?? '').trim())
  if (values['表盘上限']?.trim() && (!Number.isFinite(cap) || cap <= 0)) {
    missing.push('表盘上限必须是正整数（旧表9999、新表99999）')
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

/** 从型号行解析核算口径：模数默认 = 表盘上限 + 1（9999→10000，99999→100000）。 */
export function modelSpecFromRow(row: EntryRow): {
  code: string
  name: string
  cap: number
  modulus: number
  digits: number
  factor: number
  unit: string
  approved: boolean
  approver: string
  ruleVersion: string
} {
  const code = String(row['型号编号'] ?? '')
  const name = String(row['型号名称'] ?? code)
  const cap = Number(String(row['表盘上限'] ?? '').replace(/[^\d]/g, '')) || 0
  const digitsRaw = Number(String(row['表计位数'] ?? '').replace(/[^\d]/g, ''))
  const digits = digitsRaw > 0 ? digitsRaw : String(cap).length || 4
  const modulusRaw = Number(String(row['核算模数'] ?? '').replace(/[^\d]/g, ''))
  const modulus = modulusRaw > 0 ? modulusRaw : cap + 1
  const factor = Number(String(row['折算系数'] ?? '1').trim()) || 1
  const approved = row.status === '已核准' || String(row['核准状态'] ?? '') === '已核准'
  return {
    code,
    name,
    cap,
    modulus,
    digits,
    factor: Number.isFinite(factor) ? factor : 1,
    unit: String(row['计量单位'] ?? ''),
    approved,
    approver: String(row['核准人'] ?? ''),
    ruleVersion: String(row['生效版本'] ?? ''),
  }
}

import type { EntryRow } from '@/data/types'

export const MODULE = 'consumption'
export const ENTITY = '耗量台账段'
export const NAME = '耗量台账'
export const OPERATION_TERM = '重算台账'
export const FIELDS = ["台账编号", "日报日期", "仪表编号", "表计型号", "区间类型", "起始底数", "截止底数", "表盘上限", "核算模数", "算式", "区间耗量", "折算系数", "结算标准", "班次", "抄表时刻起", "抄表时刻止", "来源凭据", "关联读数", "区间键", "核算来源", "台账版本", "关联日报", "入账状态", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["台账编号", "仪表编号", "算式", "区间耗量"]
export const STATUS_ORDER = ["待核算", "已入账", "已调整"]
export const ACTION_RULES: Record<string, string> = {}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(_action: string): string | undefined {
  return undefined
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

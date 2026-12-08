import type { EntryRow } from '@/data/types'
import { listRows } from '@/data/local-store'

export const MODULE = 'reading'
export const ENTITY = '读数记录'
export const NAME = '读数抄表'
export const OPERATION_TERM = "记录读数"
export const FIELDS = ["抄表时间", "仪表编号", "当前读数", "表计型号", "表盘上限", "抄表顺序", "班次", "来源手机", "计量单位", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["抄表时间", "仪表编号", "当前读数"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"记录读数": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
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
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}

// ── 跨模块：读数关联设备 ──
export async function getReadingEquipment(readingId: number): Promise<EntryRow | null> {
  const readings = await listRows('reading')
  const reading = readings.find(r => Number(r.id) === readingId)
  if (!reading) return null
  const meterCode = String(reading['仪表编号'] ?? '')
  const equipments = await listRows('equipment')
  return equipments.find(e => String(e['设备编号'] ?? '').startsWith(meterCode.slice(0, 4))) ?? null
}

// ── 按仪表编号查读数 ──
export async function getReadingsByMeterCode(meterCode: string): Promise<EntryRow[]> {
  const readings = await listRows('reading')
  return readings.filter(r => String(r['仪表编号'] ?? '').includes(meterCode)).sort((a, b) =>
    String(b['抄表时间'] ?? '').localeCompare(String(a['抄表时间'] ?? '')))
}

// ── 最近读数历史 ──
export async function getRecentReadings(limit: number = 20): Promise<EntryRow[]> {
  const readings = await listRows('reading')
  return readings.sort((a, b) => String(b['抄表时间'] ?? '').localeCompare(String(a['抄表时间'] ?? ''))).slice(0, limit)
}

// ── 读数异常检测 ──
export async function detectReadingAnomaly(readingId: number): Promise<{ anomalous: boolean; value: number; threshold: number; level: string }> {
  const readings = await listRows('reading')
  const reading = readings.find(r => Number(r.id) === readingId)
  if (!reading) return { anomalous: false, value: 0, threshold: 0, level: '正常' }
  const value = parseFloat(String(reading['当前读数'] ?? '0'))
  const thresholds: Record<string, number> = { READ: 80, HIGR: 90, PRER: 100 }
  const prefix = String(reading['仪表编号'] ?? '').slice(0, 4)
  const threshold = thresholds[prefix] || 80
  if (value > threshold * 1.5) return { anomalous: true, value, threshold, level: '严重' }
  if (value > threshold) return { anomalous: true, value, threshold, level: '一般' }
  return { anomalous: false, value, threshold, level: '正常' }
}

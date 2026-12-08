import type { EntryRow } from '@/data/types'
import { listRows } from '@/data/local-store'

export const MODULE = 'report'
export const ENTITY = '巡检日报'
export const NAME = '巡检日报'
export const OPERATION_TERM = "提交日报"
export const FIELDS = ["日报日期","巡检区域","异常项数","处理状态","耗量合计","区间段数","核算版本","复算状态","登记编号","负责人","生效版本","附注"]
export const REQUIRED_FIELDS = ["日报日期","巡检区域"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"提交日报": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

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

// ── 跨模块：日报详情 ──
export async function getReportDetails(reportId: number): Promise<{ report: EntryRow | null; defects: number; readings: number; checkins: number }> {
  const reports = await listRows("report")
  const report = reports.find(r => Number(r.id) === reportId) ?? null
  if (!report) return { report: null, defects: 0, readings: 0, checkins: 0 }
  const dateStr = String(report["日报日期"] ?? "")
  const defects = (await listRows("defect")).filter(d => String(d["发现时间"] ?? "").startsWith(dateStr)).length
  const readings = (await listRows("reading")).filter(r => String(r["抄表时间"] ?? "").startsWith(dateStr)).length
  const checkins = (await listRows("checkin")).filter(c => String(c["签到时间"] ?? "").startsWith(dateStr)).length
  return { report, defects, readings, checkins }
}

// ── 日报异常统计 ──
export async function getReportAbnormalStats(): Promise<{ date: string; abnormalCount: number }[]> {
  const reports = await listRows("report")
  return reports.map(r => ({ date: String(r["日报日期"] ?? ""), abnormalCount: Number(r["异常项数"] ?? 0) })).sort((a, b) => a.date.localeCompare(b.date))
}

// ── 周趋势 ──
export async function getWeeklyTrend(): Promise<Record<string, number>> {
  const reports = await listRows("report")
  const trend: Record<string, number> = {}
  for (const r of reports) {
    const date = String(r["日报日期"] ?? "")
    if (date) trend[date] = Number(r["异常项数"] ?? 0)
  }
  return trend
}

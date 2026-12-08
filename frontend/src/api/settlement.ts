/**
 * 耗量结算应用服务：把纯核算内核（domain/meter-settlement）接到本地数据层。
 *
 * 流转口径：
 *  - 表计型号（metermodel）由签报员核准折算规则（上限/模数/系数）；
 *  - 手机换表凭据（meterchange）登记后为「待核准」，核准才参与区间拆分；
 *  - rebuildCurrentLedger() 按现场抄表顺序重算「实时核算」台账段（按区间键 upsert，幂等）；
 *  - 日报签发时把当时的段冻结为「签发快照」，签过的日报永远可按原行复算；
 *  - 迟到凭据核准后若影响已签发区间，fileSupplement() 生成唯一差额补报单与一条差额调整行；
 *    同一凭据重复提交命中去重，不再生成补报单、不再扣第二次差额。
 */
import { allRows, listRows, saveRows } from '../data/local-store'
import type { ActionResult, EntryRow } from '../data/types'
import { modelSpecFromRow } from '../domain/metermodel'
import {
  buildAllSettlement,
  changeFingerprint,
  diffAmount,
  evaluateChangeSplit,
  timeMs,
  toDialNumber,
  verifySegmentFormula,
  type ChangeSplitPreview,
  type DialModelSpec,
  type MeterChangeInput,
  type MeterReadingInput,
  type SettlementResult,
  type ConsumptionSegment,
} from '../domain/meter-settlement'

const MODULE_MODEL = 'metermodel'
const MODULE_CHANGE = 'meterchange'
const MODULE_LEDGER = 'consumption'
const MODULE_SUPPLEMENT = 'supplement'
const MODULE_REPORT = 'report'
const MODULE_READING = 'reading'

export function cell(row: EntryRow | undefined | null, field: string): string {
  if (!row) return ''
  const v = row[field]
  return v === undefined || v === null ? '' : String(v)
}

function nextId(rows: EntryRow[]): number {
  return Math.max(0, ...rows.map((r) => Number(r.id) || 0)) + 1
}

export function nowLocal(): string {
  const d = new Date()
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

// ── 行 ↔ 内核输入映射 ──

export function modelMapFromRows(rows: EntryRow[]): Map<string, DialModelSpec> {
  const map = new Map<string, DialModelSpec>()
  for (const row of rows) {
    const spec = modelSpecFromRow(row)
    if (spec.code) map.set(spec.code, spec)
  }
  return map
}

export function toReadingInput(row: EntryRow): MeterReadingInput {
  return {
    id: Number(row.id) || String(row.id),
    meterCode: cell(row, '仪表编号'),
    time: cell(row, '抄表时间'),
    value: cell(row, '当前读数'),
    seq: cell(row, '抄表顺序') || null,
    modelCode: cell(row, '表计型号') || undefined,
    shift: cell(row, '班次') || undefined,
    sourcePhone: cell(row, '来源手机') || undefined,
  }
}

export function toChangeInput(row: EntryRow): MeterChangeInput {
  const meterCode = cell(row, '仪表编号')
  const removeBase = cell(row, '拆表底数')
  const removeTime = cell(row, '拆表时刻')
  const installBase = cell(row, '新表底数')
  const installTime = cell(row, '装表时刻')
  const dedupeKey = cell(row, '凭据指纹')
    || changeFingerprint({ meterCode, removeBase, removeTime, installBase, installTime })
  const settled = cell(row, '结算状态')
  return {
    id: Number(row.id) || String(row.id),
    credentialNo: cell(row, '凭据编号'),
    meterCode,
    oldModelCode: cell(row, '旧表型号'),
    removeBase,
    removeTime,
    newModelCode: cell(row, '新表型号'),
    installBase,
    installTime,
    dedupeKey,
    approved: row.status === '已核准' || settled === '已入账' || settled === '已核算' || settled === '已补差额',
  }
}

export function computeSettlementFromRows(input: {
  modelRows: EntryRow[]
  readingRows: EntryRow[]
  changeRows: EntryRow[]
}): SettlementResult {
  return buildAllSettlement({
    models: modelMapFromRows(input.modelRows),
    readings: input.readingRows.map(toReadingInput),
    changes: input.changeRows.map(toChangeInput),
  })
}

// ── 台账行映射 ──

function ledgerFieldsFromSegment(seg: ConsumptionSegment): Record<string, string | number | boolean> {
  return {
    日报日期: seg.date,
    仪表编号: seg.meterCode,
    表计型号: seg.modelCode,
    区间类型: seg.kindLabel,
    起始底数: seg.startLabel,
    截止底数: seg.endLabel,
    表盘上限: String(seg.cap),
    核算模数: String(seg.modulus),
    算式: seg.formula,
    区间耗量: String(seg.usage),
    折算系数: String(seg.factor),
    结算标准: `按${seg.modelName}·${seg.digits}位盘·上限${seg.cap}·模数${seg.modulus}${seg.factor !== 1 ? `·系数${seg.factor}` : ''}核算`,
    班次: seg.shift,
    抄表时刻起: seg.startAt,
    抄表时刻止: seg.endAt,
    来源凭据: seg.changeCredentialNo ?? '',
    关联读数: seg.sourceReadingIds.join(','),
    区间键: seg.segmentKey,
    核算来源: '实时核算',
    台账版本: '实时核算',
    关联日报: '',
    入账状态: '已核算',
    负责人: '系统核算',
    生效版本: 'v1.0',
    附注: seg.warnings.length ? seg.warnings.join('；') : '',
  }
}

function ledgerRowFromSegment(seg: ConsumptionSegment, id: number): EntryRow {
  return {
    id,
    status: '已入账',
    pending: false,
    abnormal: seg.warnings.length > 0,
    台账编号: `LED-CUR-${id}`,
    登记编号: `LED-CUR-${id}`,
    ...ledgerFieldsFromSegment(seg),
  } as EntryRow
}

/**
 * 按现场抄表顺序重算并回写「实时核算」台账。
 * 只增删/更新 核算来源=实时核算 的行；签发快照与差额调整行保持留痕。
 * 幂等：同一批输入多次重算结果一致，不会重复堆段。
 */
export async function rebuildCurrentLedger(): Promise<{ segments: ConsumptionSegment[]; warnings: string[] }> {
  const all = await allRows()
  const modelRows = all[MODULE_MODEL] ?? []
  const readingRows = all[MODULE_READING] ?? []
  const changeRows = all[MODULE_CHANGE] ?? []
  const ledgerRows = all[MODULE_LEDGER] ?? []

  const result = computeSettlementFromRows({ modelRows, readingRows, changeRows })

  const managed = ledgerRows.filter((r) => cell(r, '核算来源') !== '实时核算')
  const existingCurrent = new Map<string, EntryRow>()
  for (const r of ledgerRows) {
    if (cell(r, '核算来源') === '实时核算' && cell(r, '区间键')) {
      existingCurrent.set(cell(r, '区间键'), r)
    }
  }
  let idCursor = nextId(ledgerRows) - 1

  const currentRows: EntryRow[] = result.segments.map((seg) => {
    const existing = existingCurrent.get(seg.segmentKey)
    if (existing) {
      return { ...existing, ...ledgerFieldsFromSegment(seg), id: existing.id, status: '已入账', pending: false } as EntryRow
    }
    idCursor += 1
    return ledgerRowFromSegment(seg, idCursor)
  })

  await saveRows(MODULE_LEDGER, [...managed, ...currentRows])
  return { segments: result.segments, warnings: result.warnings }
}

// ── 看板聚合 ──

export type SettlementBoard = {
  models: EntryRow[]
  changes: EntryRow[]
  rollovers: EntryRow[]
  ledger: EntryRow[]
  supplements: EntryRow[]
  reports: EntryRow[]
  readings: EntryRow[]
  segments: ConsumptionSegment[]
  warnings: string[]
}

export async function loadSettlementBoard(): Promise<SettlementBoard> {
  const [models, changes, rollovers, ledger, supplements, reports, readings] = await Promise.all([
    listRows(MODULE_MODEL),
    listRows(MODULE_CHANGE),
    listRows('rollover'),
    listRows(MODULE_LEDGER),
    listRows(MODULE_SUPPLEMENT),
    listRows(MODULE_REPORT),
    listRows(MODULE_READING),
  ])
  const settlement = computeSettlementFromRows({ modelRows: models, readingRows: readings, changeRows: changes })
  return {
    models, changes, rollovers, ledger, supplements, reports, readings,
    segments: settlement.segments,
    warnings: settlement.warnings,
  }
}

// ── 表计型号核准 ──

export async function approveModel(id: number, approver = '签报员·周签'): Promise<ActionResult> {
  const rows = await listRows(MODULE_MODEL)
  const idx = rows.findIndex((r) => Number(r.id) === id)
  if (idx < 0) return { ok: false, message: '没有找到对应的表计型号规则' }
  const row = rows[idx]
  const next = [...rows]
  next[idx] = {
    ...row,
    status: '已核准',
    pending: false,
    abnormal: false,
    '核准状态': '已核准',
    '核准人': approver,
    '生效版本': cell(row, '生效版本') || `RULE-${cell(row, '型号编号')}-v1`,
  }
  await saveRows(MODULE_MODEL, next)
  await rebuildCurrentLedger()
  return { ok: true, message: `型号 ${cell(row, '型号编号')} 的折算规则已核准，核算口径已按上限/模数刷新` }
}

export async function rejectModel(id: number, reason = ''): Promise<ActionResult> {
  const rows = await listRows(MODULE_MODEL)
  const idx = rows.findIndex((r) => Number(r.id) === id)
  if (idx < 0) return { ok: false, message: '没有找到对应的表计型号规则' }
  const next = [...rows]
  next[idx] = { ...rows[idx], status: '已驳回', pending: false, '核准状态': '已驳回', 附注: reason || cell(rows[idx], '附注') }
  await saveRows(MODULE_MODEL, next)
  return { ok: true, message: '型号折算规则已驳回' }
}

// ── 手机换表凭据登记（含幂等去重） ──

export type ChangeFormInput = {
  credentialNo?: string
  meterCode: string
  oldModelCode: string
  oldCap: string
  removeBase: string
  removeTime: string
  newModelCode: string
  newCap: string
  installBase: string
  installTime: string
  operator?: string
  sourcePhone?: string
  arrivedAt?: string
  remark?: string
}

function compactStamp(): string {
  return nowLocal().replace(/[-:T]/g, '')
}

export async function registerChangeCredential(input: ChangeFormInput): Promise<ActionResult & {
  duplicated?: boolean
  credentialId?: number
  fingerprint?: string
}> {
  const credentialNo = input.credentialNo?.trim() || `CHG-${compactStamp()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
  const fingerprint = changeFingerprint({
    meterCode: input.meterCode,
    removeBase: input.removeBase,
    removeTime: input.removeTime,
    installBase: input.installBase,
    installTime: input.installTime,
  })

  const rows = await listRows(MODULE_CHANGE)
  const duplicate = rows.find((r) => cell(r, '凭据指纹') === fingerprint
    || (cell(r, '凭据编号') && cell(r, '凭据编号') === credentialNo))
  if (duplicate) {
    return {
      ok: true,
      duplicated: true,
      credentialId: Number(duplicate.id),
      fingerprint,
      message: `同一换表凭据（${cell(duplicate, '凭据编号') || credentialNo}）重复补传：耗量台账与差额只调整一次，本次未重复入账`,
    }
  }

  const required: Array<[string, string]> = [
    [input.meterCode, '仪表编号'], [input.oldModelCode, '旧表型号'], [input.removeBase, '拆表底数'],
    [input.removeTime, '拆表时刻'], [input.newModelCode, '新表型号'], [input.installBase, '新表底数'],
    [input.installTime, '装表时刻'],
  ]
  const missing = required.filter(([v]) => !String(v ?? '').trim()).map(([, label]) => label)
  if (missing.length) return { ok: false, message: `缺少必填项：${missing.join('、')}` }
  if (input.installTime < input.removeTime) return { ok: false, message: '装表时刻不能早于拆表时刻' }

  const id = nextId(rows)
  const row: EntryRow = {
    id,
    status: '待核准',
    pending: true,
    abnormal: false,
    凭据编号: credentialNo,
    仪表编号: input.meterCode.trim(),
    旧表型号: input.oldModelCode,
    旧表表盘上限: input.oldCap.trim(),
    拆表底数: input.removeBase.trim(),
    拆表时刻: input.removeTime,
    新表型号: input.newModelCode,
    新表表盘上限: input.newCap.trim(),
    新表底数: input.installBase.trim(),
    装表时刻: input.installTime,
    抄表员: input.operator?.trim() || '抄表员',
    来源手机: input.sourcePhone?.trim() || 'PHONE-A',
    到达时刻: input.arrivedAt?.trim() || nowLocal(),
    凭据指纹: fingerprint,
    结算状态: '待核准',
    已扣差额: '',
    补报编号: '',
    核准人: '',
    登记编号: credentialNo,
    负责人: input.operator?.trim() || '抄表员',
    生效版本: 'v1.0',
    附注: input.remark?.trim() || '手机换表登记，待签报员核准型号规则与凭据',
  }
  await saveRows(MODULE_CHANGE, [...rows, row])
  return {
    ok: true,
    duplicated: false,
    credentialId: id,
    fingerprint,
    message: `换表凭据 ${credentialNo} 已登记（${input.meterCode}：拆表 ${input.removeBase} / 新表底数 ${input.installBase}），核准后按现场顺序拆分核算`,
  }
}

/** 在某仪表的有序读数中找换表时刻前后的相邻锚点。 */
function nearestAnchors(
  readings: MeterReadingInput[],
  meterCode: string,
  removeTime: string,
  installTime: string,
): { prev?: MeterReadingInput; next?: MeterReadingInput } {
  const meterReadings = readings
    .filter((r) => r.meterCode === meterCode && Number.isFinite(toDialNumber(r.value)))
    .sort((a, b) => timeMs(a.time) - timeMs(b.time))
  const removeAt = timeMs(removeTime)
  const installAt = timeMs(installTime)
  const prev = [...meterReadings].reverse().find((r) => {
    const t = timeMs(r.time)
    return Number.isNaN(t) || Number.isNaN(removeAt) ? true : t <= removeAt
  }) ?? meterReadings[0]
  const next = meterReadings.find((r) => {
    const t = timeMs(r.time)
    return Number.isNaN(t) || Number.isNaN(installAt) ? true : t >= installAt
  }) ?? meterReadings[meterReadings.length - 1]
  return { prev, next }
}

/** 用已落盘的换表凭据行 + 型号/读数行做拆分核对（详情弹窗同步调用）。 */
export function previewForChangeRow(
  changeRow: EntryRow,
  modelRows: EntryRow[],
  readingRows: EntryRow[],
): ChangeSplitPreview | { error: string } {
  const models = modelMapFromRows(modelRows)
  const readings = readingRows.map(toReadingInput)
  const meterCode = cell(changeRow, '仪表编号')
  const { prev, next } = nearestAnchors(
    readings,
    meterCode,
    cell(changeRow, '拆表时刻'),
    cell(changeRow, '装表时刻'),
  )
  if (!prev || !next) return { error: `仪表 ${meterCode} 缺少换表时刻前后的相邻抄表记录，无法核对拆分` }
  return evaluateChangeSplit({
    meterCode,
    prevReading: prev,
    nextReading: next,
    change: {
      credentialNo: cell(changeRow, '凭据编号') || 'PREVIEW',
      oldModelCode: cell(changeRow, '旧表型号'),
      removeBase: cell(changeRow, '拆表底数'),
      removeTime: cell(changeRow, '拆表时刻'),
      newModelCode: cell(changeRow, '新表型号'),
      installBase: cell(changeRow, '新表底数'),
      installTime: cell(changeRow, '装表时刻'),
    },
    models,
  })
}

/** 用表单当前值预览拆分结果（不落盘）。 */
export async function previewChangeCredential(input: ChangeFormInput): Promise<ChangeSplitPreview | { error: string }> {
  const all = await allRows()
  const models = modelMapFromRows(all[MODULE_MODEL] ?? [])
  const readings = (all[MODULE_READING] ?? []).map(toReadingInput)
  const meterCode = input.meterCode.trim()
  const { prev, next } = nearestAnchors(readings, meterCode, input.removeTime, input.installTime)
  if (!prev || !next) return { error: `仪表 ${meterCode} 缺少换表时刻前后的相邻抄表记录，无法预览拆分` }

  return evaluateChangeSplit({
    meterCode,
    prevReading: prev,
    nextReading: next,
    change: {
      credentialNo: input.credentialNo?.trim() || 'PREVIEW',
      oldModelCode: input.oldModelCode,
      removeBase: input.removeBase,
      removeTime: input.removeTime,
      newModelCode: input.newModelCode,
      installBase: input.installBase,
      installTime: input.installTime,
    },
    models,
  })
}

/** 重复补传同一凭据：按已存行重建表单值走登记去重，永远只返回既有凭据。 */
export async function resubmitChange(id: number): Promise<ActionResult & { duplicated?: boolean }> {
  const rows = await listRows(MODULE_CHANGE)
  const row = rows.find((r) => Number(r.id) === id)
  if (!row) return { ok: false, message: '没有找到该换表凭据' }
  const result = await registerChangeCredential({
    credentialNo: cell(row, '凭据编号'),
    meterCode: cell(row, '仪表编号'),
    oldModelCode: cell(row, '旧表型号'),
    oldCap: cell(row, '旧表表盘上限'),
    removeBase: cell(row, '拆表底数'),
    removeTime: cell(row, '拆表时刻'),
    newModelCode: cell(row, '新表型号'),
    newCap: cell(row, '新表表盘上限'),
    installBase: cell(row, '新表底数'),
    installTime: cell(row, '装表时刻'),
    operator: cell(row, '抄表员'),
    sourcePhone: cell(row, '来源手机'),
    arrivedAt: cell(row, '到达时刻'),
    remark: cell(row, '附注'),
  })
  return result
}

/** 签报员核准换表凭据：先校验两型号规则已核准，再重算台账（拆分生效）。 */
export async function approveChange(id: number, approver = '签报员·周签'): Promise<ActionResult & { segments?: ConsumptionSegment[] }> {
  const rows = await listRows(MODULE_CHANGE)
  const idx = rows.findIndex((r) => Number(r.id) === id)
  if (idx < 0) return { ok: false, message: '没有找到该换表凭据' }
  const row = rows[idx]
  const models = modelMapFromRows(await listRows(MODULE_MODEL))
  const oldCode = cell(row, '旧表型号')
  const newCode = cell(row, '新表型号')
  const oldModel = models.get(oldCode)
  const newModel = models.get(newCode)
  if (!oldModel) return { ok: false, message: `旧表型号 ${oldCode} 尚未在表计型号中登记，请先登记并核准` }
  if (!newModel) return { ok: false, message: `新表型号 ${newCode} 尚未在表计型号中登记，请先登记并核准` }
  const unapproved = [oldModel.approved ? '' : oldCode, newModel.approved ? '' : newCode].filter(Boolean)
  if (unapproved.length) {
    return { ok: false, message: `型号 ${unapproved.join('、')} 的折算规则尚未核准，签报员须先按型号核准折算规则` }
  }

  const alreadySettled = cell(row, '结算状态') === '已补差额'
  const next = [...rows]
  next[idx] = {
    ...row,
    status: '已核准',
    pending: false,
    '核准人': approver,
    '结算状态': alreadySettled ? '已补差额' : '已核算',
  }
  await saveRows(MODULE_CHANGE, next)

  const { segments } = await rebuildCurrentLedger()
  const no = cell(row, '凭据编号')
  const affected = segments.filter((s) => s.changeCredentialNo === no)
  const detail = affected.length
    ? affected.map((s) => `${s.kindLabel} ${s.startLabel}→${s.endLabel} 用量${s.usage}${s.unit}`).join('；')
    : '未落入相邻抄表区间（可在登记页查看拆分核对）'
  return {
    ok: true,
    segments: affected,
    message: `换表凭据 ${no} 已核准并按现场抄表顺序结算：${detail}`,
  }
}

export async function rejectChange(id: number, reason = ''): Promise<ActionResult> {
  const rows = await listRows(MODULE_CHANGE)
  const idx = rows.findIndex((r) => Number(r.id) === id)
  if (idx < 0) return { ok: false, message: '没有找到该换表凭据' }
  const next = [...rows]
  next[idx] = { ...rows[idx], status: '已驳回', pending: false, '结算状态': '已驳回', 附注: reason || cell(rows[idx], '附注') }
  await saveRows(MODULE_CHANGE, next)
  return { ok: true, message: '换表凭据已驳回，不参与核算' }
}

// ── 日报签发冻结与按原行复算 ──

/** 把指定日报当日的实时核算段冻结为签发快照；已冻结则幂等返回。 */
export async function freezeReport(reportId: number, signer = '签报员·周签'): Promise<ActionResult & { total?: number; count?: number; duplicated?: boolean }> {
  const reports = await listRows(MODULE_REPORT)
  const report = reports.find((r) => Number(r.id) === reportId)
  if (!report) return { ok: false, message: '没有找到该巡检日报' }

  const ledger = await listRows(MODULE_LEDGER)
  const frozenExists = ledger.some((r) => cell(r, '核算来源') === '签发快照' && cell(r, '关联日报') === String(reportId))
  if (frozenExists) {
    return { ok: true, duplicated: true, message: `日报 ${cell(report, '登记编号') || reportId} 已签发并冻结快照，可按原行复算` }
  }

  const { segments } = await rebuildCurrentLedger()
  const date = cell(report, '日报日期')
  const daySegments = segments.filter((s) => s.date === date)
  if (daySegments.length === 0) return { ok: false, message: `${date} 暂无可冻结的核算区间，请先登记相邻抄表或换表凭据` }

  const total = Math.round(daySegments.reduce((sum, s) => sum + s.usage, 0) * 1_000_000) / 1_000_000
  let ledgerId = nextId(ledger)
  const snapshotRows: EntryRow[] = daySegments.map((seg, i) => {
    ledgerId += 1
    return {
      id: ledgerId,
      status: '已入账',
      pending: false,
      abnormal: false,
      台账编号: `SNAP-R${reportId}-${i + 1}`,
      登记编号: `SNAP-R${reportId}-${i + 1}`,
      ...ledgerFieldsFromSegment(seg),
      核算来源: '签发快照',
      区间键: `frozen:R${reportId}:${seg.segmentKey}`,
      台账版本: `REPO-${reportId}-v1签发`,
      关联日报: String(reportId),
      入账状态: '已签发冻结',
      负责人: signer,
    } as EntryRow
  })
  await saveRows(MODULE_LEDGER, [...ledger, ...snapshotRows])

  const reportIdx = reports.findIndex((r) => Number(r.id) === reportId)
  const nextReports = [...reports]
  nextReports[reportIdx] = {
    ...report,
    status: '已确认',
    pending: false,
    处理状态: cell(report, '处理状态') || '已签发',
    耗量合计: String(total),
    区间段数: String(daySegments.length),
    核算版本: 'v1签发',
    复算状态: '已冻结·可按原行复算',
    负责人: cell(report, '负责人') || signer,
  }
  await saveRows(MODULE_REPORT, nextReports)

  return { ok: true, total, count: daySegments.length, message: `日报已签发：冻结 ${daySegments.length} 个区间段，耗量合计 ${total}，原始底数与算式已留痕` }
}

export type ReportRecompute = {
  report: EntryRow | null
  frozen: EntryRow[]
  checks: Array<{ ledger: EntryRow; ok: boolean; expectedRaw: number; expectedUsage: number; actualUsage: number }>
  current: ConsumptionSegment[]
  frozenByMeter: Record<string, number>
  currentByMeter: Record<string, number>
  deltasByMeter: Record<string, number>
}

/** 签过的日报按冻结原行逐段复算，并对比当前（含迟到凭据）核算结果与差额。 */
export async function recomputeReport(reportId: number): Promise<ReportRecompute> {
  const [reports, ledger, modelRows, readingRows, changeRows] = await Promise.all([
    listRows(MODULE_REPORT),
    listRows(MODULE_LEDGER),
    listRows(MODULE_MODEL),
    listRows(MODULE_READING),
    listRows(MODULE_CHANGE),
  ])
  const report = reports.find((r) => Number(r.id) === reportId) ?? null
  const frozen = ledger.filter((r) => cell(r, '核算来源') === '签发快照' && cell(r, '关联日报') === String(reportId))
  const checks = frozen.map((r) => ({
    ledger: r,
    ...verifySegmentFormula({
      startBase: cell(r, '起始底数'),
      endBase: cell(r, '截止底数'),
      modulus: cell(r, '核算模数'),
      factor: cell(r, '折算系数'),
      expectedUsage: cell(r, '区间耗量'),
    }),
  }))

  const settlement = computeSettlementFromRows({ modelRows, readingRows, changeRows })
  const date = report ? cell(report, '日报日期') : ''
  const current = settlement.segments.filter((s) => s.date === date)

  const sumByMeter = (rows: EntryRow[], field: string): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const r of rows) {
      const meter = cell(r, '仪表编号')
      out[meter] = (out[meter] ?? 0) + Number(cell(r, field) || 0)
    }
    return out
  }
  const frozenByMeter = sumByMeter(frozen, '区间耗量')
  const currentByMeter: Record<string, number> = {}
  for (const seg of current) {
    currentByMeter[seg.meterCode] = Math.round(((currentByMeter[seg.meterCode] ?? 0) + seg.usage) * 1e6) / 1e6
  }
  const meters = new Set([...Object.keys(frozenByMeter), ...Object.keys(currentByMeter)])
  const deltasByMeter: Record<string, number> = {}
  for (const m of meters) deltasByMeter[m] = diffAmount(currentByMeter[m] ?? 0, frozenByMeter[m] ?? 0)

  return { report, frozen, checks, current, frozenByMeter, currentByMeter, deltasByMeter }
}

// ── 值班员差额补报（同一凭据只扣一次） ──

export type SupplementResult = ActionResult & {
  duplicated?: boolean
  supplementId?: number
  delta?: number
  originalTotal?: number
  correctedTotal?: number
}

export async function fileSupplement(changeId: number, officer = '值班员·林值'): Promise<SupplementResult> {
  const changes = await listRows(MODULE_CHANGE)
  const changeIdx = changes.findIndex((r) => Number(r.id) === changeId)
  if (changeIdx < 0) return { ok: false, message: '没有找到该换表凭据' }
  const change = changes[changeIdx]
  const credentialNo = cell(change, '凭据编号')
  const meterCode = cell(change, '仪表编号')
  const fingerprint = cell(change, '凭据指纹')
    || changeFingerprint({
      meterCode,
      removeBase: cell(change, '拆表底数'),
      removeTime: cell(change, '拆表时刻'),
      installBase: cell(change, '新表底数'),
      installTime: cell(change, '装表时刻'),
    })
  if (change.status !== '已核准') {
    return { ok: false, message: '换表凭据尚未核准，请先由签报员核准凭据与型号规则再补报差额' }
  }

  // 幂等闸门：同一换表凭据只允许一张补报单、一次差额调整。
  const supplements = await listRows(MODULE_SUPPLEMENT)
  const existing = supplements.find((r) => cell(r, '关联换表凭据') === credentialNo
    || (cell(r, '凭据指纹') && cell(r, '凭据指纹') === fingerprint))
  if (existing) {
    return {
      ok: true,
      duplicated: true,
      supplementId: Number(existing.id),
      delta: Number(cell(existing, '差额') || 0),
      message: `同一换表凭据 ${credentialNo} 已生成补报单 ${cell(existing, '补报编号')}，重复提交只扣一次差额（${cell(existing, '差额')}）`,
    }
  }

  // 先把台账重算到最新（含本凭据拆分）。
  const { segments } = await rebuildCurrentLedger()
  const date = cell(change, '拆表时刻').slice(0, 10)

  const reports = await listRows(MODULE_REPORT)
  const dayReports = reports.filter((r) => cell(r, '日报日期') === date && r.status === '已确认')
  const report = dayReports[0] ?? null

  const ledger = await listRows(MODULE_LEDGER)
  const frozenRows = report
    ? ledger.filter((r) => cell(r, '核算来源') === '签发快照'
      && cell(r, '关联日报') === String(report.id)
      && cell(r, '仪表编号') === meterCode)
    : []
  const originalTotal = Math.round(frozenRows.reduce((sum, r) => sum + Number(cell(r, '区间耗量') || 0), 0) * 1e6) / 1e6
  const correctedTotal = Math.round(
    segments.filter((s) => s.meterCode === meterCode && s.date === date).reduce((sum, s) => sum + s.usage, 0) * 1e6,
  ) / 1e6
  const delta = diffAmount(correctedTotal, originalTotal)

  const supId = nextId(supplements)
  const supNo = `SUPP-${credentialNo.replace(/[^A-Za-z0-9]/g, '')}`
  const reason = `迟到换表凭据 ${credentialNo}（${cell(change, '来源手机')}）将 ${meterCode} 原区间按现场时刻拆为两段：`
    + `拆表段 ${cell(change, '旧表型号')} 底数 ${cell(change, '拆表底数')}、新表段 ${cell(change, '新表型号')} 底数 ${cell(change, '新表底数')}；`
    + `原签发耗量 ${originalTotal}，修正合计 ${correctedTotal}，差额 ${delta}`

  const supplementRow: EntryRow = {
    id: supId,
    status: '待确认',
    pending: true,
    abnormal: false,
    补报编号: supNo,
    日报日期: date,
    关联日报: report ? String(report.id) : '',
    仪表编号: meterCode,
    关联换表凭据: credentialNo,
    凭据指纹: fingerprint,
    原结算耗量: String(originalTotal),
    修正耗量: String(correctedTotal),
    差额: String(delta),
    补报原因: reason,
    值班员: officer,
    提交时刻: nowLocal(),
    补报状态: '已提交',
    登记编号: supNo,
    负责人: officer,
    生效版本: 'v1.0',
    附注: delta < 0 ? `扣回差额 ${Math.abs(delta)}（同一凭据仅扣一次）` : `补增差额 ${delta}`,
  }
  await saveRows(MODULE_SUPPLEMENT, [...supplements, supplementRow])

  const adjustmentKey = `ADJ:${fingerprint}`
  const adjId = nextId(ledger)
  const adjustmentRow: EntryRow = {
    id: adjId,
    status: '已调整',
    pending: false,
    abnormal: false,
    台账编号: `ADJ-${credentialNo}`,
    日报日期: date,
    仪表编号: meterCode,
    表计型号: `${cell(change, '旧表型号')}→${cell(change, '新表型号')}`,
    区间类型: '差额调整',
    起始底数: String(originalTotal),
    截止底数: String(correctedTotal),
    表盘上限: '',
    核算模数: '',
    算式: `差额 = 修正合计 ${correctedTotal} - 原签发合计 ${originalTotal} = ${delta}（凭据 ${credentialNo} 拆分两段）`,
    区间耗量: String(delta),
    折算系数: '1',
    结算标准: '迟到换表凭据差额补报·按现场抄表顺序归位·同一凭据只调整一次',
    班次: '',
    抄表时刻起: cell(change, '拆表时刻'),
    抄表时刻止: cell(change, '装表时刻'),
    来源凭据: credentialNo,
    关联读数: '',
    区间键: adjustmentKey,
    核算来源: '差额调整',
    台账版本: supNo,
    关联日报: report ? String(report.id) : '',
    入账状态: '已补差额',
    登记编号: `ADJ-${credentialNo}`,
    负责人: officer,
    生效版本: 'v1.0',
    附注: `补报单 ${supNo}；重复提交同一凭据不会再产生调整`,
  }
  await saveRows(MODULE_LEDGER, [...ledger, adjustmentRow])

  const nextChanges = [...changes]
  nextChanges[changeIdx] = {
    ...change,
    '结算状态': '已补差额',
    '已扣差额': String(delta),
    '补报编号': supNo,
  }
  await saveRows(MODULE_CHANGE, nextChanges)

  return {
    ok: true,
    duplicated: false,
    supplementId: supId,
    delta,
    originalTotal,
    correctedTotal,
    message: `差额补报已入账：原耗量 ${originalTotal} → 修正 ${correctedTotal}，差额 ${delta < 0 ? `扣减 ${Math.abs(delta)}` : `补增 ${delta}`}；补报单 ${supNo}`,
  }
}

export async function confirmSupplement(id: number, approver = '签报员·周签'): Promise<ActionResult> {
  const rows = await listRows(MODULE_SUPPLEMENT)
  const idx = rows.findIndex((r) => Number(r.id) === id)
  if (idx < 0) return { ok: false, message: '没有找到该补报单' }
  const next = [...rows]
  next[idx] = { ...rows[idx], status: '已确认', pending: false, 补报状态: '已签认', 负责人: cell(rows[idx], '负责人') || approver }
  await saveRows(MODULE_SUPPLEMENT, next)
  return { ok: true, message: `补报单 ${cell(rows[idx], '补报编号')} 已签认` }
}

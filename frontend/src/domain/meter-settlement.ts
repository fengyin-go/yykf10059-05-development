/**
 * 表计耗量核算纯内核。
 *
 * 业务口径（巡检日报耗量核算）：
 * 1. 每块表盘有自己的封顶读数：旧四位表 9999 封顶（刻度 0000..9999，模数 10000），
 *    新五位表 99999 封顶（模数 100000）。
 * 2. 相邻抄表记录的区间用量按「本型号模数」做回绕取模：
 *    usage = (后底数 - 前底数) mod modulus。
 *    例：四位表 9998 → 0003：(3 - 9998) mod 10000 = 5。
 * 3. 回绕判定只能使用该段所属表计型号的上限，严禁跨型号借上限
 *    （不能拿 99999 的模数去算四位表，也不能拿 9999 的模数去算五位表）。
 * 4. 区间内存在已核准换表凭据时，原区间被拆成两段：
 *    旧表段：相邻前次读数 → 拆表底数（用旧型号模数）；
 *    新表段：新表底数 → 相邻后次读数（用新型号模数）；
 *    拆表→装表之间是换表停机，不计耗量，两段不得跨型号取模。
 * 5. 所有结果都带原始底数、上限、模数与算式，签报员可凭原始底数逐段算回。
 *
 * 本文件不依赖 Vue / localStorage，可在 Node 下直接单测。
 */

// ── 基础类型 ──

export type DialModelSpec = {
  /** 型号编号，如 MD-OLD-4 / MD-NEW-5 */
  code: string
  /** 型号名称，如「旧表（四位9999封顶）」 */
  name: string
  /** 表盘封顶读数，9999 或 99999 */
  cap: number
  /** 回绕模数 = cap + 1 */
  modulus: number
  /** 折算系数：签报员按型号核准，1 个表盘字对应的计量单位数量 */
  factor: number
  /** 计量单位，如 m³ / 度 */
  unit: string
  /** 表盘位数 */
  digits: number
  /** 折算规则是否已经签报员核准 */
  approved: boolean
  approver?: string
  ruleVersion?: string
}

export type MeterReadingInput = {
  id: number | string
  meterCode: string
  /** 抄表时刻（YYYY-MM-DDTHH:mm 或 YYYY-MM-DD HH:mm，按现场顺序排序） */
  time: string
  /** 表盘读数，允许 "0003" 这样的前导零字符串 */
  value: string | number
  /** 现场抄表顺序号（优先于时间排序） */
  seq?: number | string | null
  /** 该次读数所属表计型号编号（读数当时的表盘型号） */
  modelCode?: string
  /** 班次，如 白班 / 夜班 */
  shift?: string
  /** 上报手机 / 来源终端，如 PHONE-A */
  sourcePhone?: string
}

export type MeterChangeInput = {
  id: number | string
  /** 换表凭据 / 单号，如 CHG-20261208-007 */
  credentialNo: string
  meterCode: string
  /** 旧表型号编号 */
  oldModelCode: string
  /** 拆表底数（旧表最后一次读数） */
  removeBase: string | number
  removeTime: string
  /** 新表型号编号 */
  newModelCode: string
  /** 新表底数（新表启用时的起始读数） */
  installBase: string | number
  installTime: string
  /** 幂等指纹：同一换表底数重复补传只允许调整一次 */
  dedupeKey: string
  /** 凭据是否已经签报员核准（只有已核准凭据参与拆分核算） */
  approved: boolean
}

export type SegmentKind = 'normal' | 'rollover' | 'change-old' | 'change-new'

export type ConsumptionSegment = {
  /** 确定性段键，台账按它 upsert，保证重复核算不产生重复行 */
  segmentKey: string
  meterCode: string
  date: string
  kind: SegmentKind
  kindLabel: string
  modelCode: string
  modelName: string
  digits: number
  cap: number
  modulus: number
  factor: number
  unit: string
  shift: string
  startAt: string
  endAt: string
  startBase: number
  endBase: number
  /** 按型号位数补零后的底数展示，如 0003 / 00003 */
  startLabel: string
  endLabel: string
  /** 表盘字差（回绕取模后） */
  rawUsage: number
  /** 乘以核准折算系数后的区间耗量 */
  usage: number
  /** 可复算算式，如 (0003 - 9998) mod 10000 = 5 */
  formula: string
  rollover: boolean
  /** 段来源读数行 id */
  sourceReadingIds: string[]
  /** 拆分时引用的换表凭据单号 */
  changeCredentialNo?: string
  ruleApproved: boolean
  warnings: string[]
}

export type SettlementResult = {
  segments: ConsumptionSegment[]
  warnings: string[]
  /** 按仪表汇总的当前核算耗量 */
  totalsByMeter: Record<string, number>
}

// ── 读数与模数工具 ──

/** 把 "0003" / 3 / "9999" 统一成整数表盘值；无法解析返回 NaN。 */
export function toDialNumber(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return Number.NaN
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : Number.NaN
  const text = String(value).trim().replace(/[,\s]/g, '')
  if (text === '') return Number.NaN
  const n = Number(text)
  return Number.isFinite(n) ? Math.trunc(n) : Number.NaN
}

/** 9999 封顶 → 模数 10000；99999 封顶 → 模数 100000。 */
export function modulusFromCap(cap: number): number {
  return Math.floor(cap) + 1
}

/** 四位表 → 10^4 = 10000；五位表 → 100000。 */
export function modulusFromDigits(digits: number): number {
  return 10 ** Math.max(1, Math.floor(digits))
}

/** 按型号位数补零展示读数。 */
export function formatDial(value: number, digits: number): string {
  const d = Math.max(1, Math.floor(digits || String(Math.max(0, value)).length || 1))
  return String(Math.max(0, Math.trunc(value))).padStart(d, '0')
}

/**
 * 回绕区间用量（表盘字）。
 * @example rolloverUsage(9998, 3, 10000) === 5
 * @example rolloverUsage(99998, 3, 100000) === 5
 */
export function rolloverUsage(prevBase: number, nextBase: number, modulus: number): number {
  const m = Math.max(2, Math.floor(modulus))
  return (((Math.trunc(nextBase) - Math.trunc(prevBase)) % m) + m) % m
}

/** 原始读数是否呈现「高底数 → 低底数」的回绕外观（仍以取模结果为准）。 */
export function looksLikeRollover(prevBase: number, nextBase: number): boolean {
  return nextBase < prevBase
}

/** 时间字符串转毫秒；兼容 `YYYY-MM-DD HH:mm` 与 `YYYY-MM-DDTHH:mm`。 */
export function timeMs(time: string): number {
  if (!time) return Number.NaN
  const normalized = String(time).trim().replace(' ', 'T')
  const ms = Date.parse(normalized)
  return Number.isNaN(ms) ? Number.NaN : ms
}

export function dateOf(time: string): string {
  return String(time ?? '').slice(0, 10)
}

/** 依据时刻推断班次（08:00–20:00 白班，其余夜班），显式班次优先。 */
export function shiftOf(time: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim()
  const ms = timeMs(time)
  if (Number.isNaN(ms)) return ''
  const hour = new Date(ms).getHours()
  return hour >= 8 && hour < 20 ? '白班' : '夜班'
}

/** 同一换表凭据的幂等指纹：仪表 + 拆表底数/时刻 + 新表底数/时刻。 */
export function changeFingerprint(input: {
  meterCode: string
  removeBase: string | number
  removeTime: string
  installBase: string | number
  installTime: string
}): string {
  return [
    String(input.meterCode).trim(),
    String(toDialNumber(input.removeBase)),
    String(input.removeTime).trim(),
    String(toDialNumber(input.installBase)),
    String(input.installTime).trim(),
  ].join('|')
}

// ── 现场抄表顺序 ──

function seqValue(seq: number | string | null | undefined): number | null {
  if (seq === null || seq === undefined || String(seq).trim() === '') return null
  const n = Number(String(seq).trim())
  return Number.isFinite(n) ? n : null
}

/**
 * 按现场抄表顺序排序：显式顺序号优先，其次抄表时刻，最后 id。
 * 迟到补传的记录只要带着现场时刻/顺序号，就会落回它在现场的位置，
 * 而不是按到达时间排到下一班之后。
 */
export function orderByFieldSequence<T extends { time: string; seq?: number | string | null; id: number | string }>(
  rows: T[],
): T[] {
  return [...rows].sort((a, b) => {
    const sa = seqValue(a.seq)
    const sb = seqValue(b.seq)
    if (sa !== null && sb !== null && sa !== sb) return sa - sb
    const ta = timeMs(a.time)
    const tb = timeMs(b.time)
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb
    const ts = String(a.time ?? '').localeCompare(String(b.time ?? ''))
    if (ts !== 0) return ts
    return Number(a.id) - Number(b.id)
  })
}

// ── 段构造 ──

const KIND_LABEL: Record<SegmentKind, string> = {
  normal: '普通区间',
  rollover: '回绕区间',
  'change-old': '换表·旧表段',
  'change-new': '换表·新表段',
}

function roundUsage(value: number, factor: number): number {
  return Math.round(value * factor * 1_000_000) / 1_000_000
}

function buildFormula(args: {
  startLabel: string
  endLabel: string
  startBase: number
  endBase: number
  modulus: number
  raw: number
  rollover: boolean
}): string {
  const op = args.rollover ? 'mod' : '-'
  if (args.rollover) {
    return `(${args.endLabel} - ${args.startLabel}) mod ${args.modulus} = ${args.raw}`
  }
  return `${args.endLabel} - ${args.startLabel} = ${args.raw}`
}

function makeSegment(args: {
  segmentKey: string
  meterCode: string
  kind: SegmentKind
  model: DialModelSpec
  startAt: string
  endAt: string
  startBase: number
  endBase: number
  startShift?: string
  endShift?: string
  sourceReadingIds: string[]
  changeCredentialNo?: string
  warnings: string[]
}): ConsumptionSegment {
  const { model } = args
  const raw = rolloverUsage(args.startBase, args.endBase, model.modulus)
  const rollover = looksLikeRollover(args.startBase, args.endBase) || raw !== args.endBase - args.startBase
  const startLabel = formatDial(args.startBase, model.digits)
  const endLabel = formatDial(args.endBase, model.digits)
  const warnings = [...args.warnings]
  if (args.startBase > model.cap) {
    warnings.push(`起始底数 ${startLabel} 超出${model.code}表盘上限 ${model.cap}，不得借用其他型号上限`)
  }
  if (args.endBase > model.cap) {
    warnings.push(`截止底数 ${endLabel} 超出${model.code}表盘上限 ${model.cap}，不得借用其他型号上限`)
  }
  if (!model.approved) {
    warnings.push(`型号 ${model.code} 的折算规则尚未经签报员核准，耗量暂按系数 ${model.factor} 试算`)
  }
  const shift = [args.startShift ?? shiftOf(args.startAt), args.endShift ?? shiftOf(args.endAt)]
    .filter(Boolean)
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .join('→')
  return {
    segmentKey: args.segmentKey,
    meterCode: args.meterCode,
    date: dateOf(args.startAt) || dateOf(args.endAt),
    kind: args.kind,
    kindLabel: KIND_LABEL[args.kind],
    modelCode: model.code,
    modelName: model.name,
    digits: model.digits,
    cap: model.cap,
    modulus: model.modulus,
    factor: model.factor,
    unit: model.unit,
    shift,
    startAt: args.startAt,
    endAt: args.endAt,
    startBase: args.startBase,
    endBase: args.endBase,
    startLabel,
    endLabel,
    rawUsage: raw,
    usage: roundUsage(raw, model.factor),
    formula: buildFormula({ startLabel, endLabel, startBase: args.startBase, endBase: args.endBase, modulus: model.modulus, raw, rollover }),
    rollover,
    sourceReadingIds: args.sourceReadingIds,
    changeCredentialNo: args.changeCredentialNo,
    ruleApproved: model.approved,
    warnings,
  }
}

function modelOrFallback(models: Map<string, DialModelSpec>, code: string | undefined, fallback?: DialModelSpec): DialModelSpec | undefined {
  if (code && models.has(code)) return models.get(code)
  return fallback
}

// ── 换表拆分预览（表单实时核对用，与正式核算同一套口径） ──

export type ChangeSplitPreview = {
  oldSegment: ConsumptionSegment
  newSegment: ConsumptionSegment
  /** 未考虑换表时把整段按前次读数型号做的朴素回绕结果（日报原引用口径） */
  naiveSegment: ConsumptionSegment
  correctedUsage: number
  naiveUsage: number
  /** 修正合计 - 原结算合计；负数即需要扣回的差额 */
  delta: number
  warnings: string[]
}

/**
 * 给定相邻两个抄表锚点与换表凭据的两组底数，核算「拆分两段」与「不换表整段」的差额。
 * 标准样例：prev=9998(旧四位) remove=9999；install=1(新五位/四位均可) next=3。
 * 旧段 1 + 新段 2 = 3；朴素整段 (3-9998) mod 10000 = 5；差额 -2。
 */
export function evaluateChangeSplit(args: {
  meterCode: string
  prevReading: MeterReadingInput
  nextReading: MeterReadingInput
  change: Pick<MeterChangeInput, 'credentialNo' | 'oldModelCode' | 'removeBase' | 'removeTime' | 'newModelCode' | 'installBase' | 'installTime'>
  models: Map<string, DialModelSpec>
  fallbackOldModel?: DialModelSpec
  fallbackNewModel?: DialModelSpec
}): ChangeSplitPreview | { error: string } {
  const { prevReading, nextReading, change, models } = args
  const oldModel = modelOrFallback(models, change.oldModelCode, args.fallbackOldModel)
  const newModel = modelOrFallback(models, change.newModelCode, args.fallbackNewModel)
  const prevValue = toDialNumber(prevReading.value)
  const nextValue = toDialNumber(nextReading.value)
  const removeValue = toDialNumber(change.removeBase)
  const installValue = toDialNumber(change.installBase)
  if (!oldModel) return { error: `找不到旧表型号 ${change.oldModelCode} 的表盘规则` }
  if (!newModel) return { error: `找不到新表型号 ${change.newModelCode} 的表盘规则` }
  if ([prevValue, nextValue, removeValue, installValue].some(Number.isNaN)) {
    return { error: '底数必须是数字读数（允许前导零，如 0003）' }
  }

  const warnings: string[] = []
  const oldSegment = makeSegment({
    segmentKey: `preview:${args.meterCode}:old:${change.credentialNo}`,
    meterCode: args.meterCode,
    kind: 'change-old',
    model: oldModel,
    startAt: prevReading.time,
    endAt: change.removeTime,
    startBase: prevValue,
    endBase: removeValue,
    startShift: prevReading.shift,
    endShift: shiftOf(change.removeTime),
    sourceReadingIds: [String(prevReading.id), `change:${change.credentialNo}:remove`],
    changeCredentialNo: change.credentialNo,
    warnings: [],
  })
  const newSegment = makeSegment({
    segmentKey: `preview:${args.meterCode}:new:${change.credentialNo}`,
    meterCode: args.meterCode,
    kind: 'change-new',
    model: newModel,
    startAt: change.installTime,
    endAt: nextReading.time,
    startBase: installValue,
    endBase: nextValue,
    startShift: shiftOf(change.installTime),
    endShift: nextReading.shift,
    sourceReadingIds: [`change:${change.credentialNo}:install`, String(nextReading.id)],
    changeCredentialNo: change.credentialNo,
    warnings: [],
  })

  // 朴素整段：签报员在迟到凭据到达前，只会用前次读数当时的型号口径把 9998→0003 算成 5。
  const naiveModel = modelOrFallback(models, prevReading.modelCode, oldModel) ?? oldModel
  const naiveSegment = makeSegment({
    segmentKey: `preview:${args.meterCode}:naive:${prevReading.id}->${nextReading.id}`,
    meterCode: args.meterCode,
    kind: looksLikeRollover(prevValue, nextValue) ? 'rollover' : 'normal',
    model: naiveModel,
    startAt: prevReading.time,
    endAt: nextReading.time,
    startBase: prevValue,
    endBase: nextValue,
    startShift: prevReading.shift,
    endShift: nextReading.shift,
    sourceReadingIds: [String(prevReading.id), String(nextReading.id)],
    warnings: [],
  })

  warnings.push(...oldSegment.warnings, ...newSegment.warnings, ...naiveSegment.warnings)
  const correctedUsage = roundUsage(oldSegment.usage + newSegment.usage, 1)
  const naiveUsage = naiveSegment.usage
  return {
    oldSegment,
    newSegment,
    naiveSegment,
    correctedUsage,
    naiveUsage,
    delta: roundUsage(correctedUsage - naiveUsage, 1),
    warnings: Array.from(new Set(warnings)),
  }
}

// ── 整表 / 全站核算 ──

type Pair = { a: MeterReadingInput; b: MeterReadingInput; index: number }

/** 判断换表拆表时刻是否落在相邻抄表对 [a.time, b.time] 内。 */
function changeInPair(ch: MeterChangeInput, pair: Pair): boolean {
  const t = timeMs(ch.removeTime)
  const ta = timeMs(pair.a.time)
  const tb = timeMs(pair.b.time)
  if (!Number.isNaN(t) && !Number.isNaN(ta) && !Number.isNaN(tb)) {
    const lo = Math.min(ta, tb)
    const hi = Math.max(ta, tb)
    return t >= lo && t <= hi
  }
  const rt = String(ch.removeTime)
  return rt >= String(pair.a.time) && rt <= String(pair.b.time)
}

/** 为一个仪表构建全部区间段。 */
export function buildSegmentsForMeter(
  meterCode: string,
  readings: MeterReadingInput[],
  changes: MeterChangeInput[],
  models: Map<string, DialModelSpec>,
  fallbackModel?: DialModelSpec,
): ConsumptionSegment[] {
  const warnings: string[] = []
  const ordered = orderByFieldSequence(
    readings.filter((r) => r.meterCode === meterCode && Number.isFinite(toDialNumber(r.value))),
  )
  const approvedChanges = changes
    .filter((c) => c.meterCode === meterCode && c.approved)
    .sort((x, y) => timeMs(x.removeTime) - timeMs(y.removeTime))

  const pairs: Pair[] = []
  for (let i = 0; i < ordered.length - 1; i += 1) {
    pairs.push({ a: ordered[i], b: ordered[i + 1], index: i })
  }

  // 每张换表凭据按拆表时刻分配给唯一一对相邻读数（现场顺序），保证只拆一次。
  const assigned = new Map<number, MeterChangeInput[]>()
  for (const ch of approvedChanges) {
    const pair = pairs.find((p) => changeInPair(ch, p))
    if (!pair) {
      warnings.push(`换表凭据 ${ch.credentialNo} 的拆表时刻 ${ch.removeTime} 找不到相邻抄表区间，已跳过拆分`)
      continue
    }
    const list = assigned.get(pair.index) ?? []
    list.push(ch)
    assigned.set(pair.index, list)
  }

  const segments: ConsumptionSegment[] = []
  const meterWarnings: string[] = []

  for (const pair of pairs) {
    const chs = assigned.get(pair.index) ?? []
    if (chs.length === 0) {
      const { a, b } = pair
      const model = modelOrFallback(models, a.modelCode ?? b.modelCode, fallbackModel)
      if (!model) {
        meterWarnings.push(`仪表 ${meterCode} 的读数 ${a.id}→${b.id} 找不到表计型号规则，无法核算`)
        continue
      }
      const prev = toDialNumber(a.value)
      const next = toDialNumber(b.value)
      const rollover = looksLikeRollover(prev, next)
      segments.push(
        makeSegment({
          segmentKey: `seg:${meterCode}:direct:${a.id}->${b.id}`,
          meterCode,
          kind: rollover ? 'rollover' : 'normal',
          model,
          startAt: a.time,
          endAt: b.time,
          startBase: prev,
          endBase: next,
          startShift: a.shift,
          endShift: b.shift,
          sourceReadingIds: [String(a.id), String(b.id)],
          warnings: [],
        }),
      )
      continue
    }

    // 该区间被一张或多张换表凭据切开。构造边界节点链：
    //   前次读数 → 拆表底数 ‖ 新表底数 →（下一张拆表底数 ‖ 新表底数 → …）→ 后次读数
    // 拆表→装表是换表停机，跨型号且不产耗量段；其余每条边按「终点表盘所属型号」取模数。
    type Boundary = {
      key: string
      at: string
      base: number
      shift?: string
      modelCode?: string
      refId: string
      /** 该节点若是拆表/装表边界，记录对应凭据与型号角色 */
      boundary?: { change: MeterChangeInput; role: 'remove' | 'install' }
    }
    const bounds: Boundary[] = [
      { key: `reading:${pair.a.id}`, at: pair.a.time, base: toDialNumber(pair.a.value), shift: pair.a.shift, modelCode: pair.a.modelCode, refId: String(pair.a.id) },
    ]
    for (const ch of chs) {
      bounds.push({
        key: `remove:${ch.credentialNo}`, at: ch.removeTime, base: toDialNumber(ch.removeBase),
        shift: shiftOf(ch.removeTime), modelCode: ch.oldModelCode,
        refId: `change:${ch.credentialNo}:remove`, boundary: { change: ch, role: 'remove' },
      })
      bounds.push({
        key: `install:${ch.credentialNo}`, at: ch.installTime, base: toDialNumber(ch.installBase),
        shift: shiftOf(ch.installTime), modelCode: ch.newModelCode,
        refId: `change:${ch.credentialNo}:install`, boundary: { change: ch, role: 'install' },
      })
    }
    bounds.push({
      key: `reading:${pair.b.id}`, at: pair.b.time, base: toDialNumber(pair.b.value), shift: pair.b.shift, modelCode: pair.b.modelCode, refId: String(pair.b.id),
    })

    for (let i = 0; i < bounds.length - 1; i += 1) {
      const from = bounds[i]
      const to = bounds[i + 1]
      // 拆表 → 装表：换表停机间隙，不核算耗量。
      if (from.boundary?.role === 'remove' && to.boundary?.role === 'install'
        && from.boundary.change.credentialNo === to.boundary.change.credentialNo) {
        continue
      }
      // 边的核算型号按表盘归属选取：进入拆表节点用该凭据旧型号；
      // 离开装表节点用该凭据新型号；普通读数边用读数自带型号。
      let edgeModelCode: string | undefined
      if (to.boundary?.role === 'remove') {
        edgeModelCode = to.boundary.change.oldModelCode
      } else if (from.boundary?.role === 'install') {
        edgeModelCode = from.boundary.change.newModelCode
      } else {
        edgeModelCode = to.modelCode ?? from.modelCode
      }
      const model = modelOrFallback(models, edgeModelCode, fallbackModel)
      if (!model) {
        meterWarnings.push(`仪表 ${meterCode} 区间 ${from.refId}→${to.refId} 缺少型号规则（${edgeModelCode ?? '未指定'}）`)
        continue
      }
      const endingRemove = to.boundary?.role === 'remove' ? to.boundary.change : undefined
      const leavingInstall = from.boundary?.role === 'install' ? from.boundary.change : undefined
      const kind: SegmentKind = endingRemove ? 'change-old' : leavingInstall ? 'change-new' : 'normal'
      const credentialNo = endingRemove?.credentialNo ?? leavingInstall?.credentialNo
      segments.push(
        makeSegment({
          segmentKey: `seg:${meterCode}:chain:${from.key}->${to.key}`,
          meterCode,
          kind,
          model,
          startAt: from.at,
          endAt: to.at,
          startBase: from.base,
          endBase: to.base,
          startShift: from.shift,
          endShift: to.shift,
          sourceReadingIds: [from.refId, to.refId],
          changeCredentialNo: credentialNo,
          warnings: [],
        }),
      )
    }
  }

  return segments
    .filter((s) => Number.isFinite(s.rawUsage))
    .sort((x, y) => timeMs(x.startAt) - timeMs(y.startAt) || x.segmentKey.localeCompare(y.segmentKey))
    .map((s) => ({ ...s, warnings: Array.from(new Set([...s.warnings, ...meterWarnings])) }))
}

/** 全站核算：按仪表分组生成段与汇总。 */
export function buildAllSettlement(args: {
  readings: MeterReadingInput[]
  changes: MeterChangeInput[]
  models: Map<string, DialModelSpec>
  fallbackModelByMeter?: Record<string, DialModelSpec>
}): SettlementResult {
  const meterCodes = Array.from(new Set(args.readings.map((r) => r.meterCode).filter(Boolean)))
  for (const ch of args.changes) {
    if (!meterCodes.includes(ch.meterCode)) meterCodes.push(ch.meterCode)
  }
  const segments: ConsumptionSegment[] = []
  const warnings: string[] = []
  const totalsByMeter: Record<string, number> = {}

  for (const meterCode of meterCodes) {
    const meterSegments = buildSegmentsForMeter(
      meterCode,
      args.readings,
      args.changes,
      args.models,
      args.fallbackModelByMeter?.[meterCode],
    )
    segments.push(...meterSegments)
    for (const s of meterSegments) warnings.push(...s.warnings)
    totalsByMeter[meterCode] = roundUsage(
      meterSegments.reduce((sum, s) => sum + s.usage, 0),
      1,
    )
  }

  return { segments, warnings: Array.from(new Set(warnings)), totalsByMeter }
}

/**
 * 按台账行里保存的原始底数/模数复算一段，供「签过的日报按原行复算」。
 * 返回重算值与是否一致。
 */
export function verifySegmentFormula(stored: {
  startBase: string | number
  endBase: string | number
  modulus: string | number
  factor?: string | number
  expectedUsage?: string | number
  formula?: string
}): { ok: boolean; expectedRaw: number; expectedUsage: number; actualUsage: number } {
  const prev = toDialNumber(stored.startBase)
  const next = toDialNumber(stored.endBase)
  const modulus = Number(stored.modulus)
  const factor = stored.factor === undefined || stored.factor === '' ? 1 : Number(stored.factor)
  const expectedRaw = rolloverUsage(prev, next, Number.isFinite(modulus) ? modulus : 10000)
  const expectedUsage = roundUsage(expectedRaw, Number.isFinite(factor) ? factor : 1)
  const actualUsage = stored.expectedUsage === undefined || stored.expectedUsage === ''
    ? expectedUsage
    : Number(stored.expectedUsage)
  return {
    ok: expectedUsage === actualUsage,
    expectedRaw,
    expectedUsage,
    actualUsage: Number.isFinite(actualUsage) ? actualUsage : Number.NaN,
  }
}

/** 差额 = 修正合计 - 原签发合计（负数表示扣回）。 */
export function diffAmount(corrected: number, original: number): number {
  return roundUsage(corrected - original, 1)
}

/**
 * 耗量核算内核自检：`npm run test:settlement`
 * 仅依赖 TypeScript 编译后的纯函数内核，不触碰浏览器存储。
 * 覆盖任务中的关键数值口径：
 *  - 四位表 9998→0003 未换表用量 5（模数 10000）
 *  - 五位表 99998→00003 用量 5（模数 100000）
 *  - 跨型号换表把区间拆成 9998→9999=1 与 00001→00003=2，修正合计 3，差额 -2
 *  - 回绕不得跨型号借上限（误用 100000 模数会得到 90005）
 *  - 幂等指纹与原行复算校验
 */
import assert from 'node:assert/strict'
import {
  buildAllSettlement,
  changeFingerprint,
  evaluateChangeSplit,
  rolloverUsage,
  verifySegmentFormula,
  type DialModelSpec,
} from '../src/domain/meter-settlement'

const OLD4: DialModelSpec = {
  code: 'MD-OLD-4', name: '旧表·四位9999封顶', cap: 9999, modulus: 10000,
  factor: 1, unit: 'm³', digits: 4, approved: true,
}
const NEW5: DialModelSpec = {
  code: 'MD-NEW-5', name: '新表·五位99999封顶', cap: 99999, modulus: 100000,
  factor: 1, unit: 'm³', digits: 5, approved: true,
}
const models = new Map([[OLD4.code, OLD4], [NEW5.code, NEW5]])

assert.equal(rolloverUsage(9998, 3, 10000), 5)
assert.equal(rolloverUsage(99998, 3, 100000), 5)
assert.equal(rolloverUsage(9998, 3, 100000), 90005, '跨型号借上限必须得到错误结果，用以反衬按型号取模')

const split = evaluateChangeSplit({
  meterCode: 'MTR-4D-01',
  prevReading: { id: 4, meterCode: 'MTR-4D-01', time: '2026-12-08T08:10', value: '9998', modelCode: 'MD-OLD-4' },
  nextReading: { id: 5, meterCode: 'MTR-4D-01', time: '2026-12-08T20:10', value: '0003', modelCode: 'MD-NEW-5' },
  change: {
    credentialNo: 'CHG-20261208-007',
    oldModelCode: 'MD-OLD-4', removeBase: '9999', removeTime: '2026-12-08T13:05',
    newModelCode: 'MD-NEW-5', installBase: '00001', installTime: '2026-12-08T13:20',
  },
  models,
})
assert.ok(!('error' in split))
if ('error' in split) throw new Error(split.error)
assert.equal(split.oldSegment.usage, 1)
assert.equal(split.newSegment.usage, 2)
assert.equal(split.correctedUsage, 3)
assert.equal(split.naiveUsage, 5)
assert.equal(split.delta, -2)

const settlement = buildAllSettlement({
  models,
  readings: [
    { id: 4, meterCode: 'MTR-4D-01', time: '2026-12-08T08:10', value: '9998', modelCode: 'MD-OLD-4', seq: 1 },
    { id: 5, meterCode: 'MTR-4D-01', time: '2026-12-08T20:10', value: '0003', modelCode: 'MD-NEW-5', seq: 3 },
  ],
  changes: [{
    id: 1, credentialNo: 'CHG-20261208-007', meterCode: 'MTR-4D-01',
    oldModelCode: 'MD-OLD-4', removeBase: '9999', removeTime: '2026-12-08T13:05',
    newModelCode: 'MD-NEW-5', installBase: '00001', installTime: '2026-12-08T13:20',
    dedupeKey: 'fp', approved: true,
  }],
})
assert.deepEqual(
  settlement.segments.map((s) => [s.kind, s.usage, s.modulus]),
  [['change-old', 1, 10000], ['change-new', 2, 100000]],
)

const fp1 = changeFingerprint({ meterCode: 'M', removeBase: 9999, removeTime: 't1', installBase: '0001', installTime: 't2' })
const fp2 = changeFingerprint({ meterCode: 'M', removeBase: '9999', removeTime: 't1', installBase: 1, installTime: 't2' })
assert.equal(fp1, fp2)

assert.ok(verifySegmentFormula({ startBase: '9998', endBase: '0003', modulus: '10000', expectedUsage: '5' }).ok)
assert.ok(!verifySegmentFormula({ startBase: '9998', endBase: '0003', modulus: '10000', expectedUsage: '90005' }).ok)

console.log('settlement selftest OK: 9998→0003=5; split 1+2=3; delta=-2; model-scoped modulus; fingerprint; recompute')

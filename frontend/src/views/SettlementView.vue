<template>
  <section class="page settlement-page" data-testid="settlement-view">
    <header class="page-head">
      <div>
        <h2>耗量结算台</h2>
        <p class="page-desc">
          相邻抄表核算区间耗量 → 按表计型号上限回绕 → 手机换表拆两段 → 回写耗量台账 → 日报汇总签发与原行复算 → 迟到凭据差额补报（同一凭据只扣一次）
        </p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="rebuild-ledger" type="button" :disabled="busy" @click="doRebuild">
          {{ busy ? '核算中…' : '按现场顺序重算台账' }}
        </button>
        <button class="btn" data-testid="settlement-refresh" type="button" @click="load">刷新数据</button>
      </div>
    </header>

    <p v-if="notice" class="notice-bar" :class="`notice-${notice.kind}`" data-testid="settlement-message" role="status">
      {{ notice.text }}
    </p>
    <p v-if="errorText" class="error-text" data-testid="settlement-error">{{ errorText }}</p>

    <div class="stat-row board-stats">
      <article class="stat-card"><span class="stat-label">表计型号规则</span><strong class="stat-value">{{ board.models.length }}</strong></article>
      <article class="stat-card"><span class="stat-label">已核准折算规则</span><strong class="stat-value">{{ approvedModelCount }}</strong></article>
      <article class="stat-card"><span class="stat-label">换表凭据</span><strong class="stat-value">{{ board.changes.length }}</strong></article>
      <article class="stat-card"><span class="stat-label">待核准凭据</span><strong class="stat-value">{{ pendingChangeCount }}</strong></article>
      <article class="stat-card"><span class="stat-label">台账段行</span><strong class="stat-value">{{ board.ledger.length }}</strong></article>
      <article class="stat-card"><span class="stat-label">差额补报单</span><strong class="stat-value">{{ board.supplements.length }}</strong></article>
    </div>

    <div class="rule-strip">
      <span>核算式：<code>用量 = (后底数 − 前底数) mod (表盘上限 + 1) × 折算系数</code></span>
      <span data-testid="canonical-rollover">旧表四位 9999 封顶（模数 10000）：9998 → 0003 = <b>5</b></span>
      <span>新表五位 99999 封顶（模数 100000）：99998 → 00003 = <b>5</b></span>
      <span><b>回绕判定不能跨型号借上限</b>：每段只取所属型号的封顶与模数</span>
      <span>换表区间拆两段，旧段用旧型号模数、新段用新型号模数</span>
      <span>恢复联网后按现场抄表顺序结算，迟到底数按拆装时刻归位，<b>不计入下一班新用量</b></span>
    </div>

    <!-- ① 表计型号核准 -->
    <h3 class="section-title"><span class="step-no">①</span> 表计型号与折算规则（签报员按型号核准）</h3>
    <div class="table-scroll">
      <table class="data-table" data-testid="model-table">
        <thead>
          <tr>
            <th>型号编号</th><th>型号名称</th><th>位数</th><th>表盘上限</th><th>核算模数</th>
            <th>折算系数</th><th>单位</th><th>核准状态</th><th>核准人</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in board.models" :key="String(m.id)" :data-testid="`model-row-${m.id}`">
            <td class="mono">{{ m['型号编号'] }}</td>
            <td>{{ m['型号名称'] }}</td>
            <td>{{ m['表计位数'] }}</td>
            <td class="mono">{{ m['表盘上限'] }}</td>
            <td class="mono">{{ m['核算模数'] }}</td>
            <td class="mono">{{ m['折算系数'] }}</td>
            <td>{{ m['计量单位'] }}</td>
            <td><span class="badge" :class="modelBadgeClass(String(m.status))">{{ m.status }}</span></td>
            <td>{{ m['核准人'] || '—' }}</td>
            <td class="row-actions">
              <button
                v-if="m.status !== '已核准'"
                class="link"
                type="button"
                :data-testid="`model-approve-${m.id}`"
                @click="doApproveModel(Number(m.id))"
              >核准折算规则</button>
              <span v-else class="muted-text">规则已生效</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- ② 手机换表登记 -->
    <h3 class="section-title"><span class="step-no">②</span> 手机换表登记（抄表员登记表盘上限、底数与拆装时刻）</h3>
    <div class="settle-grid">
      <form class="panel entry-form" data-testid="change-form" @submit.prevent="submitChange">
        <div class="form-grid">
          <label class="field">
            <span>凭据编号</span>
            <input v-model="form.credentialNo" data-testid="change-credential-no" placeholder="留空自动生成" />
          </label>
          <label class="field">
            <span>仪表编号 *</span>
            <input v-model="form.meterCode" data-testid="change-meter-code" placeholder="如 MTR-4D-01" required />
          </label>
          <label class="field">
            <span>抄表员</span>
            <input v-model="form.operator" data-testid="change-operator" placeholder="抄表员·赵磊" />
          </label>
          <label class="field">
            <span>来源手机</span>
            <select v-model="form.sourcePhone" data-testid="change-source-phone">
              <option>PHONE-A（班长手机）</option>
              <option>PHONE-B（换表手机）</option>
              <option>PHONE-C（换表手机）</option>
              <option>PHONE-OTHER（其他手机）</option>
            </select>
          </label>

          <fieldset class="dial-field old-dial">
            <legend>旧表 · 拆表</legend>
            <label class="field">
              <span>旧表型号 *</span>
              <select v-model="form.oldModelCode" data-testid="change-old-model" @change="syncCap('old')">
                <option value="">请选择型号</option>
                <option v-for="m in board.models" :key="`old-${String(m.id)}`" :value="String(m['型号编号'])">
                  {{ m['型号编号'] }}｜{{ m['型号名称'] }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>旧表表盘上限 *</span>
              <input v-model="form.oldCap" data-testid="change-old-cap" inputmode="numeric" placeholder="9999" />
            </label>
            <label class="field">
              <span>拆表底数 *</span>
              <input v-model="form.removeBase" data-testid="change-remove-base" inputmode="numeric" placeholder="如 9999 / 0003" />
            </label>
            <label class="field">
              <span>拆表时刻 *</span>
              <input v-model="form.removeTime" type="datetime-local" data-testid="change-remove-time" />
            </label>
          </fieldset>

          <fieldset class="dial-field new-dial">
            <legend>新表 · 装表</legend>
            <label class="field">
              <span>新表型号 *</span>
              <select v-model="form.newModelCode" data-testid="change-new-model" @change="syncCap('new')">
                <option value="">请选择型号</option>
                <option v-for="m in board.models" :key="`new-${String(m.id)}`" :value="String(m['型号编号'])">
                  {{ m['型号编号'] }}｜{{ m['型号名称'] }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>新表表盘上限 *</span>
              <input v-model="form.newCap" data-testid="change-new-cap" inputmode="numeric" placeholder="99999" />
            </label>
            <label class="field">
              <span>新表底数 *</span>
              <input v-model="form.installBase" data-testid="change-install-base" inputmode="numeric" placeholder="如 00001" />
            </label>
            <label class="field">
              <span>装表时刻 *</span>
              <input v-model="form.installTime" type="datetime-local" data-testid="change-install-time" />
            </label>
          </fieldset>

          <label class="field span-2">
            <span>备注 / 现场情况</span>
            <textarea v-model="form.remark" rows="2" data-testid="change-remark"></textarea>
          </label>
        </div>
        <div class="form-actions">
          <button class="btn ghost" type="button" data-testid="fill-canonical" @click="fillCanonical">填入 9998→0003 迟到样例</button>
          <button class="btn" type="button" data-testid="change-preview" @click="doPreview">预览拆分核对</button>
          <button class="btn primary" type="submit" data-testid="change-submit" :disabled="busy">登记换表凭据</button>
        </div>

        <div v-if="previewError" class="preview-box preview-error" data-testid="change-preview-result">
          <p class="error-text">{{ previewError }}</p>
        </div>
        <div v-else-if="previewResult" class="preview-box" data-testid="change-preview-result">
          <div class="preview-grid">
            <div class="preview-seg old-seg">
              <h4>拆表段 · 旧表 {{ previewResult.oldSegment.modelCode }}（{{ previewResult.oldSegment.cap }} 封顶）</h4>
              <p class="mono formula">{{ previewResult.oldSegment.formula }}</p>
              <p>用量 <b data-testid="preview-old-usage">{{ previewResult.oldSegment.usage }}</b> {{ previewResult.oldSegment.unit }}</p>
            </div>
            <div class="preview-seg new-seg">
              <h4>新表段 · 新表 {{ previewResult.newSegment.modelCode }}（{{ previewResult.newSegment.cap }} 封顶）</h4>
              <p class="mono formula">{{ previewResult.newSegment.formula }}</p>
              <p>用量 <b data-testid="preview-new-usage">{{ previewResult.newSegment.usage }}</b> {{ previewResult.newSegment.unit }}</p>
            </div>
            <div class="preview-seg naive-seg">
              <h4>不换表整段 · 日报原引用口径</h4>
              <p class="mono formula">{{ previewResult.naiveSegment.formula }}</p>
              <p>原用量 <b data-testid="preview-naive-usage">{{ previewResult.naiveUsage }}</b> ｜ 拆分修正合计 <b data-testid="preview-corrected-usage">{{ previewResult.correctedUsage }}</b></p>
              <p>差额 <b :class="previewResult.delta < 0 ? 'delta-neg' : 'delta-pos'" data-testid="preview-delta">
                {{ previewResult.delta > 0 ? '+' : '' }}{{ previewResult.delta }}
              </b>（负数即扣回）</p>
            </div>
          </div>
        </div>
      </form>

      <div class="panel change-list-panel">
        <h4 class="panel-title">换表凭据列表（重复补传自动去重）</h4>
        <div class="table-scroll">
          <table class="data-table compact-table" data-testid="change-table">
            <thead>
              <tr>
                <th>凭据编号</th><th>仪表</th><th>拆表数 / 时刻</th><th>新表底数 / 时刻</th>
                <th>来源手机 / 到达</th><th>状态</th><th>结算状态</th><th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in board.changes" :key="String(c.id)" :data-testid="`change-row-${c.id}`" :data-status="String(c.status)">
                <td class="mono">{{ c['凭据编号'] }}</td>
                <td>{{ c['仪表编号'] }}</td>
                <td>
                  <span class="mono dial">{{ c['拆表底数'] }}</span>
                  <small class="cell-sub">{{ c['拆表时刻'] }}<br />{{ c['旧表型号'] }}·上限{{ c['旧表表盘上限'] }}</small>
                </td>
                <td>
                  <span class="mono dial">{{ c['新表底数'] }}</span>
                  <small class="cell-sub">{{ c['装表时刻'] }}<br />{{ c['新表型号'] }}·上限{{ c['新表表盘上限'] }}</small>
                </td>
                <td><small class="cell-sub">{{ c['来源手机'] }}<br />到达 {{ c['到达时刻'] }}</small></td>
                <td><span class="badge" :class="modelBadgeClass(String(c.status))">{{ c.status }}</span></td>
                <td>
                  {{ c['结算状态'] || '—' }}
                  <small v-if="c['已扣差额'] !== '' && c['已扣差额'] !== undefined" class="cell-sub">
                    差额 {{ c['已扣差额'] }}<br />{{ c['补报编号'] }}
                  </small>
                </td>
                <td class="row-actions">
                  <button class="link" type="button" :data-testid="`change-detail-${c.id}`" @click="openChangeDetail(c)">拆分核对</button>
                  <button v-if="c.status === '待核准'" class="link" type="button" :data-testid="`change-approve-${c.id}`" @click="doApproveChange(Number(c.id))">核准并核算</button>
                  <button class="link" type="button" :data-testid="`change-resubmit-${c.id}`" @click="doResubmit(Number(c.id))">重复补传</button>
                  <button
                    v-if="c.status === '已核准' && !hasSupplement(c)"
                    class="link link-strong"
                    type="button"
                    :data-testid="`supplement-create-${c.id}`"
                    @click="doFileSupplement(Number(c.id))"
                  >值班员补报差额</button>
                </td>
              </tr>
              <tr v-if="!board.changes.length">
                <td colspan="8" class="empty-state">暂无换表凭据</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- ③ 耗量台账 -->
    <h3 class="section-title"><span class="step-no">③</span> 耗量台账（核算结果回写，凭原始底数可算回每段用量）</h3>
    <div class="table-scroll">
      <table class="data-table ledger-table" data-testid="ledger-table">
        <thead>
          <tr>
            <th>台账编号</th><th>日期</th><th>仪表</th><th>型号</th><th>区间类型</th>
            <th>起始底数</th><th>截止底数</th><th>模数</th><th>算式</th><th>耗量</th>
            <th>班次</th><th>来源凭据</th><th>来源 / 版本</th><th>入账状态</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="l in ledgerView"
            :key="String(l.id)"
            :data-testid="`ledger-row-${l.id}`"
            :class="{ 'row-frozen': l['核算来源'] === '签发快照', 'row-adjust': l['核算来源'] === '差额调整' }"
          >
            <td class="mono">{{ l['台账编号'] }}</td>
            <td>{{ l['日报日期'] }}</td>
            <td>{{ l['仪表编号'] }}</td>
            <td class="mono">{{ l['表计型号'] }}</td>
            <td><span class="badge" :class="kindBadgeClass(String(l['区间类型']))">{{ l['区间类型'] }}</span></td>
            <td class="mono dial">{{ l['起始底数'] }}</td>
            <td class="mono dial">{{ l['截止底数'] }}</td>
            <td class="mono">{{ l['核算模数'] || '—' }}</td>
            <td class="mono formula-cell">{{ l['算式'] }}</td>
            <td class="mono strong-usage">{{ l['区间耗量'] }}</td>
            <td>{{ l['班次'] || '—' }}</td>
            <td class="mono">{{ l['来源凭据'] || '—' }}</td>
            <td><small class="cell-sub">{{ l['核算来源'] }}<br />{{ l['台账版本'] }}</small></td>
            <td>{{ l['入账状态'] }}</td>
          </tr>
          <tr v-if="!ledgerView.length">
            <td colspan="14" class="empty-state">台账暂无段行，点击「按现场顺序重算台账」生成</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- ④ 日报复算 -->
    <h3 class="section-title"><span class="step-no">④</span> 巡检日报汇总更新与原行复算</h3>
    <div class="table-scroll">
      <table class="data-table" data-testid="report-table">
        <thead>
          <tr>
            <th>日报编号</th><th>日期</th><th>巡检区域</th><th>异常项数</th>
            <th>耗量合计</th><th>区间段数</th><th>核算版本 / 复算状态</th><th>状态</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in reportView" :key="String(r.id)" :data-testid="`report-row-${r.id}`">
            <td class="mono">{{ r['登记编号'] }}</td>
            <td>{{ r['日报日期'] }}</td>
            <td>{{ r['巡检区域'] }}</td>
            <td>{{ r['异常项数'] }}</td>
            <td class="mono strong-usage">{{ r['耗量合计'] || '—' }}</td>
            <td class="mono">{{ r['区间段数'] || '—' }}</td>
            <td><small class="cell-sub">{{ r['核算版本'] || '未核算' }}<br />{{ r['复算状态'] || r['处理状态'] || '—' }}</small></td>
            <td><span class="badge" :class="reportBadgeClass(String(r.status))">{{ r.status }}</span></td>
            <td class="row-actions">
              <button class="link" type="button" :data-testid="`report-recompute-${r.id}`" @click="openRecompute(Number(r.id))">按原行复算</button>
              <button v-if="r.status !== '已确认'" class="link link-strong" type="button" :data-testid="`report-sign-${r.id}`" @click="doFreeze(Number(r.id))">签发冻结</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- ⑤ 差额补报 -->
    <h3 class="section-title"><span class="step-no">⑤</span> 差额补报单（值班员据新凭据补报差额，重复提交只扣一次）</h3>
    <div class="table-scroll">
      <table class="data-table" data-testid="supplement-table">
        <thead>
          <tr>
            <th>补报编号</th><th>日报</th><th>仪表</th><th>关联换表凭据</th>
            <th>原结算耗量</th><th>修正耗量</th><th>差额</th><th>值班员</th><th>状态</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="sp in board.supplements" :key="String(sp.id)" :data-testid="`supplement-row-${sp.id}`">
            <td class="mono">{{ sp['补报编号'] }}</td>
            <td>{{ sp['日报日期'] }}<small class="cell-sub">日报#{{ sp['关联日报'] }}</small></td>
            <td>{{ sp['仪表编号'] }}</td>
            <td class="mono">{{ sp['关联换表凭据'] }}</td>
            <td class="mono">{{ sp['原结算耗量'] }}</td>
            <td class="mono">{{ sp['修正耗量'] }}</td>
            <td class="mono strong-usage" :class="Number(sp['差额']) < 0 ? 'delta-neg' : 'delta-pos'" data-testid="supplement-delta">{{ sp['差额'] }}</td>
            <td>{{ sp['值班员'] }}</td>
            <td><span class="badge" :class="sp.status === '已确认' ? 'badge-ok' : 'badge-warning'">{{ sp['补报状态'] }} / {{ sp.status }}</span></td>
            <td class="row-actions">
              <button v-if="sp.status !== '已确认'" class="link" type="button" :data-testid="`supplement-confirm-${sp.id}`" @click="doConfirmSupplement(Number(sp.id))">签认补报</button>
              <span v-else class="muted-text">已签认</span>
            </td>
          </tr>
          <tr v-if="!board.supplements.length">
            <td colspan="10" class="empty-state">
              暂无补报单：迟到换表凭据核准后，在②凭据行点击「值班员补报差额」，同一凭据只会生成一张补报单、只扣一次差额
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 日报复算弹窗 -->
    <div v-if="recomputeData" class="modal-backdrop" data-testid="recompute-modal" @click.self="recomputeData = null">
      <div class="modal wide-modal">
        <h3>日报原行复算 · {{ recomputeData.report?.['登记编号'] ?? `#${recomputeData.report?.id ?? ''}` }}</h3>
        <p class="page-desc">
          {{ recomputeData.report?.['日报日期'] }} {{ recomputeData.report?.['巡检区域'] }}
          ｜上半部分验证签发冻结原行，下半部分对照含迟到凭据的当前核算与差额
        </p>
        <div class="recompute-block">
          <h4>签发冻结原行逐段验证</h4>
          <div class="table-scroll">
            <table class="data-table" data-testid="recompute-frozen-table">
              <thead><tr><th>冻结台账</th><th>原始底数算式</th><th>登记耗量</th><th>按原行重算</th><th>结论</th></tr></thead>
              <tbody>
                <tr v-for="c in recomputeData.checks" :key="String(c.ledger.id)" :data-testid="`recompute-check-${c.ledger.id}`">
                  <td class="mono">{{ c.ledger['台账编号'] }}</td>
                  <td class="mono formula-cell">{{ c.ledger['算式'] }}</td>
                  <td class="mono">{{ c.actualUsage }}</td>
                  <td class="mono">{{ c.expectedUsage }}</td>
                  <td><span class="badge" :class="c.ok ? 'badge-ok' : 'badge-danger'" data-testid="recompute-check-ok">{{ c.ok ? '一致' : '不一致' }}</span></td>
                </tr>
                <tr v-if="!recomputeData.checks.length">
                  <td colspan="5" class="empty-state">该日报暂无签发冻结行，可在日报行点击「签发冻结」</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="recompute-block">
          <h4>当前核算（已核准凭据参与拆分，按现场顺序）</h4>
          <div class="table-scroll">
            <table class="data-table" data-testid="recompute-current-table">
              <thead><tr><th>仪表</th><th>区间类型</th><th>算式</th><th>用量</th><th>来源凭据</th></tr></thead>
              <tbody>
                <tr v-for="seg in recomputeData.current" :key="seg.segmentKey">
                  <td>{{ seg.meterCode }}</td>
                  <td><span class="badge" :class="kindBadgeClass(seg.kindLabel)">{{ seg.kindLabel }}</span></td>
                  <td class="mono formula-cell">{{ seg.formula }}</td>
                  <td class="mono strong-usage">{{ seg.usage }}{{ seg.unit }}</td>
                  <td class="mono">{{ seg.changeCredentialNo || '—' }}</td>
                </tr>
                <tr v-if="!recomputeData.current.length">
                  <td colspan="5" class="empty-state">当日暂无核算段</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="delta-summary" data-testid="recompute-delta">
          <span v-for="(delta, meter) in recomputeData.deltasByMeter" :key="meter" class="delta-chip">
            {{ meter }}：原签发 {{ recomputeData.frozenByMeter[meter] ?? 0 }} → 当前 {{ recomputeData.currentByMeter[meter] ?? 0 }}
            ，差额
            <b :class="delta < 0 ? 'delta-neg' : 'delta-pos'">{{ delta > 0 ? '+' : '' }}{{ delta }}</b>
          </span>
          <span v-if="!Object.keys(recomputeData.deltasByMeter).length" class="muted-text">无对照仪表</span>
        </div>
        <div class="modal-actions">
          <button class="btn primary" type="button" data-testid="recompute-close" @click="recomputeData = null">关闭复算</button>
        </div>
      </div>
    </div>

    <!-- 凭据拆分核对弹窗 -->
    <div v-if="detailChange" class="modal-backdrop" data-testid="change-detail-modal" @click.self="detailChange = null">
      <div class="modal">
        <h3>换表凭据拆分核对 · {{ detailChange['凭据编号'] }}</h3>
        <template v-if="detailSplit">
          <div class="preview-grid">
            <div class="preview-seg old-seg">
              <h4>拆表段（{{ detailSplit.oldSegment.modelCode }}）</h4>
              <p class="mono formula">{{ detailSplit.oldSegment.formula }}</p>
              <p>拆表数：{{ detailChange['拆表底数'] }}（上限 {{ detailChange['旧表表盘上限'] }}）｜时刻 {{ detailChange['拆表时刻'] }}</p>
              <p>本段用量 <b data-testid="detail-old-usage">{{ detailSplit.oldSegment.usage }}</b> {{ detailSplit.oldSegment.unit }}</p>
            </div>
            <div class="preview-seg new-seg">
              <h4>新表段（{{ detailSplit.newSegment.modelCode }}）</h4>
              <p class="mono formula">{{ detailSplit.newSegment.formula }}</p>
              <p>新表底数：{{ detailChange['新表底数'] }}（上限 {{ detailChange['新表表盘上限'] }}）｜时刻 {{ detailChange['装表时刻'] }}</p>
              <p>本段用量 <b data-testid="detail-new-usage">{{ detailSplit.newSegment.usage }}</b> {{ detailSplit.newSegment.unit }}</p>
            </div>
            <div class="preview-seg naive-seg">
              <h4>原区间整算对照</h4>
              <p class="mono formula">{{ detailSplit.naiveSegment.formula }}</p>
              <p>原用量 {{ detailSplit.naiveUsage }} ｜ 拆分合计 {{ detailSplit.correctedUsage }} ｜ 差额
                <b :class="detailSplit.delta < 0 ? 'delta-neg' : 'delta-pos'" data-testid="detail-delta">{{ detailSplit.delta > 0 ? '+' : '' }}{{ detailSplit.delta }}</b>
              </p>
            </div>
          </div>
          <p v-if="detailSplit.warnings.length" class="error-text">{{ detailSplit.warnings.join('；') }}</p>
        </template>
        <p v-else class="error-text" data-testid="detail-error">{{ detailError }}</p>
        <div class="modal-actions">
          <button class="btn primary" type="button" data-testid="change-detail-close" @click="detailChange = null">关闭</button>
        </div>
      </div>
    </div>

    <footer class="page-foot">
      <span>数据持久化在浏览器本机存储；所有耗量均由原始底数、型号上限与拆装时刻实时推导，签报员可逐段算回</span>
      <span v-if="board.warnings.length" class="warn-text">{{ board.warnings.length }} 条核算提示</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { EntryRow } from '@/data/types'
import {
  approveChange,
  approveModel,
  confirmSupplement,
  fileSupplement,
  freezeReport,
  loadSettlementBoard,
  previewChangeCredential,
  previewForChangeRow,
  rebuildCurrentLedger,
  recomputeReport,
  registerChangeCredential,
  resubmitChange,
  type ChangeFormInput,
  type ReportRecompute,
  type SettlementBoard,
} from '@/api/settlement'
import type { ChangeSplitPreview } from '@/domain/meter-settlement'

const emptyBoard = (): SettlementBoard => ({
  models: [], changes: [], rollovers: [], ledger: [], supplements: [], reports: [], readings: [],
  segments: [], warnings: [],
})

const board = ref<SettlementBoard>(emptyBoard())
const busy = ref(false)
const errorText = ref('')
const notice = ref<{ text: string; kind: 'ok' | 'warn' | 'err' } | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | undefined

const previewResult = ref<ChangeSplitPreview | null>(null)
const previewError = ref('')
const detailChange = ref<EntryRow | null>(null)
const recomputeData = ref<ReportRecompute | null>(null)

const form = ref<ChangeFormInput>({
  credentialNo: '',
  meterCode: '',
  oldModelCode: '',
  oldCap: '',
  removeBase: '',
  removeTime: '',
  newModelCode: '',
  newCap: '',
  installBase: '',
  installTime: '',
  operator: '抄表员·赵磊',
  sourcePhone: 'PHONE-A（班长手机）',
  arrivedAt: '',
  remark: '',
})

const approvedModelCount = computed(() => board.value.models.filter((m) => m.status === '已核准').length)
const pendingChangeCount = computed(() => board.value.changes.filter((c) => c.status === '待核准').length)

const ledgerView = computed<EntryRow[]>(() => {
  const sourceOrder: Record<string, number> = { 签发快照: 0, 实时核算: 1, 差额调整: 2 }
  return [...board.value.ledger].sort((a, b) => {
    const sa = sourceOrder[String(a['核算来源'] ?? '')] ?? 9
    const sb = sourceOrder[String(b['核算来源'] ?? '')] ?? 9
    if (sa !== sb) return sa - sb
    return Number(a.id) - Number(b.id)
  })
})

const reportView = computed<EntryRow[]>(() =>
  [...board.value.reports].sort((a, b) => String(b['日报日期'] ?? '').localeCompare(String(a['日报日期'] ?? ''))),
)

const detailPreview = computed<ChangeSplitPreview | { error: string } | null>(() => {
  if (!detailChange.value) return null
  return previewForChangeRow(detailChange.value, board.value.models, board.value.readings)
})
const detailSplit = computed<ChangeSplitPreview | null>(() => {
  const p = detailPreview.value
  return p && !('error' in p) ? p : null
})
const detailError = computed(() => {
  const p = detailPreview.value
  return p && 'error' in p ? p.error : ''
})

function flash(text: string, kind: 'ok' | 'warn' | 'err' = 'ok') {
  notice.value = { text, kind }
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.value = null }, 9000)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

async function load() {
  try {
    board.value = await loadSettlementBoard()
  } catch (error) {
    errorText.value = errorMessage(error)
  }
}

async function init() {
  try {
    await rebuildCurrentLedger()
  } catch (error) {
    console.warn('初始台账重算失败', error)
  }
  await load()
}

onMounted(init)

async function doRebuild() {
  busy.value = true
  errorText.value = ''
  try {
    const result = await rebuildCurrentLedger()
    await load()
    flash(`已按现场抄表顺序重算 ${result.segments.length} 个台账段${result.warnings.length ? `，${result.warnings.length} 条提示` : ''}`)
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

function modelBadgeClass(status: string): string {
  if (status === '已核准' || status === '已登记' || status === '已确认') return 'badge-ok'
  if (status === '已驳回' || status === '已撤销') return 'badge-danger'
  return 'badge-warning'
}

function kindBadgeClass(kind: string): string {
  if (kind.includes('调整')) return 'badge-danger'
  if (kind.includes('换表')) return 'badge-info'
  if (kind.includes('回绕')) return 'badge-warning'
  return 'badge-ok'
}

function reportBadgeClass(status: string): string {
  if (status === '已确认') return 'badge-ok'
  if (status === '已撤回') return 'badge-danger'
  return 'badge-warning'
}

function syncCap(which: 'old' | 'new') {
  const code = which === 'old' ? form.value.oldModelCode : form.value.newModelCode
  const model = board.value.models.find((m) => String(m['型号编号']) === code)
  if (!model) return
  const cap = String(model['表盘上限'] ?? '')
  if (which === 'old') form.value.oldCap = cap
  else form.value.newCap = cap
}

function fillCanonical() {
  form.value = {
    credentialNo: '',
    meterCode: 'MTR-4D-01',
    oldModelCode: 'MD-OLD-4',
    oldCap: '9999',
    removeBase: '9999',
    removeTime: '2026-12-08T13:05',
    newModelCode: 'MD-NEW-5',
    newCap: '99999',
    installBase: '00001',
    installTime: '2026-12-08T13:20',
    operator: '换表班·李工',
    sourcePhone: 'PHONE-B（换表手机）',
    arrivedAt: '',
    remark: '四位表9998→0003区间内的迟到换表凭据样例（与种子凭据同指纹，提交将命中重复补传拦截）',
  }
  previewResult.value = null
  previewError.value = ''
}

async function doPreview() {
  errorText.value = ''
  previewError.value = ''
  previewResult.value = null
  try {
    const result = await previewChangeCredential(form.value)
    if ('error' in result) previewError.value = result.error
    else previewResult.value = result
  } catch (error) {
    previewError.value = errorMessage(error)
  }
}

async function submitChange() {
  busy.value = true
  errorText.value = ''
  try {
    const result = await registerChangeCredential(form.value)
    if (!result.ok) {
      errorText.value = result.message
      return
    }
    flash(result.message, result.duplicated ? 'warn' : 'ok')
    if (!result.duplicated) {
      form.value = {
        ...form.value,
        credentialNo: '',
        removeBase: '',
        removeTime: '',
        installBase: '',
        installTime: '',
        remark: '',
      }
      previewResult.value = null
      previewError.value = ''
    }
    await load()
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

async function doApproveModel(id: number) {
  busy.value = true
  try {
    const result = await approveModel(id)
    flash(result.message, result.ok ? 'ok' : 'err')
    await load()
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

async function doApproveChange(id: number) {
  busy.value = true
  try {
    const result = await approveChange(id)
    flash(result.message, result.ok ? 'ok' : 'err')
    await load()
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

async function doResubmit(id: number) {
  busy.value = true
  try {
    const result = await resubmitChange(id)
    flash(result.message, result.ok ? (result.duplicated ? 'warn' : 'ok') : 'err')
    await load()
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

function hasSupplement(change: EntryRow): boolean {
  const no = String(change['凭据编号'] ?? '')
  const fp = String(change['凭据指纹'] ?? '')
  return board.value.supplements.some(
    (sp) => String(sp['关联换表凭据'] ?? '') === no || (fp && String(sp['凭据指纹'] ?? '') === fp),
  )
}

async function doFileSupplement(id: number) {
  busy.value = true
  try {
    const result = await fileSupplement(id)
    flash(result.message, result.ok ? (result.duplicated ? 'warn' : 'ok') : 'err')
    await load()
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

async function doConfirmSupplement(id: number) {
  busy.value = true
  try {
    const result = await confirmSupplement(id)
    flash(result.message, result.ok ? 'ok' : 'err')
    await load()
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

async function doFreeze(id: number) {
  busy.value = true
  try {
    const result = await freezeReport(id)
    flash(result.message, result.ok ? (result.duplicated ? 'warn' : 'ok') : 'err')
    await load()
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    busy.value = false
  }
}

async function openRecompute(id: number) {
  try {
    recomputeData.value = await recomputeReport(id)
  } catch (error) {
    errorText.value = errorMessage(error)
  }
}

function openChangeDetail(change: EntryRow) {
  detailChange.value = change
}
</script>

<style scoped>
.settlement-page { padding: 8px 0 24px; }
.board-stats { margin: 14px 0; }
.stat-card { min-width: 130px; }
.rule-strip {
  display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: center;
  background: #fff; border: 1px solid var(--border); border-left: 4px solid #708c70;
  border-radius: 10px; padding: 12px 16px; margin: 12px 0 20px; font-size: 13px; color: #344e40;
}
.rule-strip code { background: #eef3ec; padding: 2px 6px; border-radius: 4px; font-family: 'IBM Plex Mono', monospace; }
.rule-strip b { color: #163e32; font-size: 15px; }
.section-title { font-size: 18px; margin: 26px 0 12px; display: flex; align-items: center; gap: 8px; }
.step-no {
  display: inline-grid; place-items: center; width: 26px; height: 26px; border-radius: 50%;
  background: #173c32; color: #dce9cc; font-size: 14px; font-weight: 700; flex-shrink: 0;
}
.notice-bar { border-radius: 8px; padding: 10px 14px; font-size: 13px; margin: 10px 0; border: 1px solid transparent; }
.notice-ok { background: #ecfdf3; border-color: #abefc6; color: #067647; }
.notice-warn { background: #fffaeb; border-color: #fedf89; color: #b54708; }
.notice-err { background: #fef3f2; border-color: #fecdca; color: #b42318; }
.muted-text { color: #64748b; font-size: 12px; }
.warn-text { color: #b54708; font-size: 12px; }
.mono { font-family: 'IBM Plex Mono', ui-monospace, monospace; white-space: nowrap; }
.dial { font-weight: 700; letter-spacing: 0.04em; }
.formula-cell { white-space: normal; min-width: 220px; font-size: 12px; }
.strong-usage { font-weight: 700; font-size: 15px; }
.cell-sub { color: #64748b; font-size: 11px; line-height: 1.5; }
.badge { padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.badge-ok { background: #d1fadf; color: #067647; }
.badge-warning { background: #fef0c7; color: #b54708; }
.badge-danger { background: #fee4e2; color: #b42318; }
.badge-info { background: #dbeafe; color: #1e40af; }
.delta-neg { color: #b42318; font-weight: 800; }
.delta-pos { color: #067647; font-weight: 800; }
.link-strong { font-weight: 700; }
.settle-grid { display: grid; grid-template-columns: minmax(380px, 5fr) minmax(420px, 7fr); gap: 16px; align-items: start; }
.panel { background: #fff; border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
.panel-title { margin: 0 0 12px; font-size: 15px; }
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 12px; }
.field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
.field input, .field select, .field textarea {
  font: inherit; color: #192e27; border: 1px solid #9eafa4; border-radius: 6px; padding: 8px; width: 100%;
  background: #fff;
}
.span-2 { grid-column: 1 / -1; }
.dial-field { border: 1px dashed #9eafa4; border-radius: 8px; padding: 10px; margin: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 8px 10px; }
.dial-field legend { font-size: 12px; font-weight: 700; padding: 0 6px; }
.old-dial { border-color: #b45309; background: #fffbeb; }
.new-dial { border-color: #1d4ed8; background: #eff6ff; }
.form-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 12px; }
.preview-box { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 12px; }
.preview-error { border: 1px solid #fecdca; background: #fef3f2; border-radius: 8px; padding: 10px; }
.preview-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.preview-seg { border-radius: 8px; padding: 12px; border: 1px solid var(--border); background: #fafbfc; }
.preview-seg h4 { margin: 0 0 8px; font-size: 13px; }
.preview-seg p { margin: 6px 0; font-size: 13px; }
.old-seg { border-top: 3px solid #b45309; }
.new-seg { border-top: 3px solid #1d4ed8; }
.naive-seg { border-top: 3px solid #64748b; background: #f8fafc; }
.change-list-panel { min-width: 0; }
.compact-table { font-size: 12px; }
.row-frozen { background: #f4f8f1; }
.row-frozen td:first-child { box-shadow: inset 3px 0 0 #708c70; }
.row-adjust { background: #fef3f2; }
.row-adjust td:first-child { box-shadow: inset 3px 0 0 #dc2626; }
.wide-modal { width: min(980px, 100%); }
.recompute-block { margin-bottom: 16px; }
.recompute-block h4 { margin: 0 0 8px; font-size: 14px; }
.delta-summary { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.delta-chip { background: #f0f4ee; border: 1px solid var(--border); border-radius: 999px; padding: 6px 14px; font-size: 13px; }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
@media (max-width: 1100px) {
  .settle-grid { grid-template-columns: 1fr; }
}
@media (max-width: 720px) {
  .form-grid { grid-template-columns: 1fr; }
  .dial-field { grid-template-columns: 1fr; }
  .stat-card { min-width: 0; }
}
</style>

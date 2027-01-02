/** Live CAD obligations derived from settled tool executions. No tool is dispatched here. */
import type { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

type Scope = NonNullable<ReturnType<typeof cadScopes.get>> & { pausedByUser?: boolean }
type StepPin = { path: string; build: string | undefined; revision?: string | undefined; hash: string | undefined }
type InspectionPin = StepPin & { baseline: StepPin | undefined }
type Pending = NonNullable<Scope['pending']> & { inspection?: InspectionPin }
type BuildInput = Extract<Scope['simulationInput'], { build: string }> & { inspected?: boolean }

function currentBuild(scope: Scope): BuildInput | undefined {
  const input = scope.simulationInput
  return input && 'build' in input ? input : undefined
}

function resume(scope: Scope) {
  delete scope.pausedByUser
  delete scope.paused
}

/** A known pre-dispatch error has no write to replay. */
export const correction = { stage: '核对工具错误', next: '对照上次工具结果核对参数和当前状态。只纠正可恢复的错误，不原样重试。' }
/** Only an executor-confirmed missing job can release a polling lock on failure. */
type Uncertain = NonNullable<Scope['unknownWrites']> extends Map<string, infer T> ? T & { inspection?: InspectionPin } : never
export type Recovery = Pending | Uncertain | 'read' | 'missing' | 'conflict'

/** End stages for an explicitly limited task, in the order offered by the tool. */
export const endStages = ['build', 'inspect', 'thermal', 'thermal_inspect', 'no_publish'] as const

const polls: Record<string, string> = {
  build: 'status', inspect: 'inspection', publish_parametric: 'parametric',
  thermal_inspect: 'thermal_inspection', thermal_start: 'thermal_status',
  structural_start: 'structural_status', optimization_start: 'optimization_status', optimization_resume: 'optimization_status',
}

const checks: Record<string, string> = {
  template: 'parametric', start: 'parametric', edit_cell: 'cells', insert_cell: 'cells', run_cells: 'cells',
  save_assembly: 'assembly', restore_assembly: 'assembly', relations: 'relations',
  publish: 'status', thermal_publish: 'thermal_status', optimization_delivery: 'optimization_deliveries',
  thermal_cancel: 'thermal_status', structural_cancel: 'structural_status', optimization_cancel: 'optimization_status',
}

/** Writes to the same model or assembly share a retry guard. */
export function writeKey(action: string, run?: string) {
  if (['build', 'publish', 'template', 'start', 'edit_cell', 'insert_cell', 'run_cells', 'publish_parametric'].includes(action)) return 'model'
  if (action === 'save_assembly' || action === 'restore_assembly') return 'assembly'
  return run && (action.endsWith('_cancel') || action === 'thermal_publish' || action === 'optimization_delivery')
    ? action + '/' + run : action
}

/** Describe the read that can resolve a lost response, without dispatching another write. */
export function writeRecovery(action: string, run?: string, source?: string): Uncertain {
  const check = checks[action] ?? polls[action] ?? ''
  const known = action.endsWith('_cancel') || ['publish', 'thermal_publish', 'optimization_delivery', 'optimization_resume'].includes(action)
  const id = known ? run : undefined
  const list = { build: 'builds', thermal_start: 'thermal', structural_start: 'structural', optimization_start: 'optimization_list' }[action]
  const lookup = list ? `先用 ${list} 找到此次任务编号，再用 ${check} 核对` : `用 ${check}${id ? ' run=' + id : ''} 核对`
  const next = `${action} 结果未知。请${lookup}，不要重复提交。无法确认时用 task intent=blocked 说明缺失的记录和恢复办法，不得宣称成功。`
  return { action, check, since: Date.now(), next, ...(id && { run: id }), ...(source && { source }) }
}

function rememberWrite(scope: Scope, write: Uncertain) {
  scope.unknownWrites ??= new Map()
  scope.unknownWrites.set(writeKey(write.action, write.run), write)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Recover the submitted STEP identities for both inline and later status reads. */
export function inspectionPin(args: Record<string, unknown>): InspectionPin | undefined {
  if (typeof args.stepPath !== 'string') return
  const hash = (value: unknown) => typeof value === 'string' ? value.replace(/^sha256:/, '') : undefined
  return {
    path: args.stepPath.replaceAll('\\', '/'), build: typeof args.run === 'string' ? args.run : undefined,
    hash: hash(args.sourceHash),
    baseline: typeof args.baselineStepPath === 'string' ? {
      path: args.baselineStepPath, hash: hash(args.baselineHash),
      build: typeof args.baselineRun === 'string' ? args.baselineRun : undefined,
      revision: typeof args.baselineRevision === 'string' ? args.baselineRevision : undefined,
    } : undefined,
  }
}

/** Verify the job inputs and any completed report against the submitted identities. */
export function matchesInspection(job: Record<string, unknown>, pin: InspectionPin) {
  function matches(input: unknown, expected: StepPin) {
    return record(input) && input.path === expected.path && input.build === expected.build
      && input.revision === expected.revision && typeof input.sha256 === 'string'
      && /^[a-f0-9]{64}$/.test(input.sha256) && (expected.hash === undefined || input.sha256 === expected.hash)
  }
  if (!matches(job.source, pin) || (pin.baseline ? !matches(job.baseline, pin.baseline) : job.baseline !== undefined)) return false
  if (job.state !== 'succeeded') return job.state === 'queued' || job.state === 'running' || job.state === 'failed' || job.state === 'cancelled'
  const report = job.result
  return record(report) && record(report.source) && record(job.source) && report.source.sha256 === job.source.sha256
    && (pin.baseline ? record(report.baseline) && report.baseline.sha256 === pin.baseline.hash : report.baseline === undefined)
}

function answered(value: unknown) {
  return record(value) && Array.isArray(value.answers)
    && value.answers.some(answer => record(answer) && ((typeof answer.custom === 'string' && answer.custom.trim())
      || (Array.isArray(answer.selected) && answer.selected.length > 0)))
}

const cadSkills = new Set(['cadflow', 'castudio', 'thermal-sim', 'structural-sim', 'heatsink-optimization'])

function readsCadGuide(exec: ToolExecution) {
  const args = exec.arguments
  if (!record(args)) return false
  if (exec.name === 'skill') return typeof args.name === 'string' && cadSkills.has(args.name)
  if (exec.name !== 'read' || typeof args.file_path !== 'string') return false
  const path = args.file_path.replaceAll('\\', '/')
  const skill = path.match(/(?:^|\/)\.(?:coserve|agents|claude)\/skills\/([^/]+)\/(?:SKILL\.md|references\/.+\.md)$/)?.[1]
  return skill !== undefined && cadSkills.has(skill)
}

/**
 * A start response is insufficient for a progress handoff. The matching status read must confirm a live job.
 * @param pending - run recorded on submission.
 * @param text - successful response to that run's status request.
 * @returns the model-facing handoff only while the service still owns active work.
 */
export function progressHandoff(pending: Pending, text: string) {
  const { poll, run } = pending
  const value: unknown = JSON.parse(text)
  const job = poll === 'parametric' && record(value) ? value.job : value
  if (poll === 'inspection' && (!record(job) || job.id !== run || (pending.inspection && !matchesInspection(job, pending.inspection))))
    throw new Error('Unverified inspection. Job or STEP input differs from the submitted inspection. Discard this result.')
  if (!record(job) || job.id !== run) return
  const state = poll === 'optimization_status' ? job.phase : job.state
  const active = poll === 'optimization_status'
    ? ['preparing', 'awaiting_proposal', 'claimed', 'building', 'inspecting', 'solving', 'verifying']
    : ['queued', 'preparing', 'running']
  if (typeof state !== 'string' || !active.includes(state)) return
  const query = poll === 'parametric' ? `parametric 核对 job.id=${run}` : `${poll} run=${run}`
  return `任务 ${run} 仍在执行（${state}）。可继续查询，或向用户说明进度和任务编号，提示稍后用 cad_part ${query} 恢复查询。不得声称已完成或重复提交。`
}

function staleJob(job: Record<string, unknown>) {
  return !!job.stale || (Array.isArray(job.staleInputs) && job.staleInputs.length > 0)
}

const unpublished = '若未发布，如实说明未发布及原因即可结束，不得声称已交付。'

function candidateWarning(job: Record<string, unknown>) {
  const review = job.candidateReview
  if (!record(review)) return ''
  if (review.repeatedChangesOutsidePick) return '选区外同类几何也有变化。先核对修改范围，未经确认保留上一版。'
  if (record(review.lostFaceContact) && review.lostFaceContact.advisory)
    return '原有面接触可能已改变。核对实体对及用户意图，已获授权且符合要求时继续发布。'
  if (review.lostFaceContact) return '按几何匹配推测，原有面接触已失去。核对实体对及用户意图，未经确认保留上一版。'
  return ''
}

function cellsSettled(value: unknown) {
  if (!record(value) || typeof value.result !== 'string') return false
  let report: unknown
  try { report = JSON.parse(value.result) } catch { return false }
  if (!record(report) || report.error || staleJob(report) || (report.state !== undefined && report.state !== 'succeeded')) return false
  if (report.cells === undefined) return report.state === 'succeeded'
  return Array.isArray(report.cells) && report.cells.length > 0
    && report.cells.every(cell => record(cell) && (cell.status === 'idle' || cell.status === 'ok')
      && !cell.blocked && !(Array.isArray(cell.errors) && cell.errors.length))
}

/** Mirror Studio's judgedCheck and checksPassed semantics without turning measurements into verdicts. */
function inspectionAdvice(job: Record<string, unknown>) {
  const features = record(job.result) ? job.result.features : undefined
  const checks = record(features) && Array.isArray(features.checks) ? features.checks : []
  const judged = checks.filter(check => check.request.target != null || check.request.depths != null || check.request.annotation != null)
  const review = record(job.localReview) ? job.localReview : undefined
  if (staleJob(job)
    || checks.some(check => check.status === 'fail') || judged.some(check => check.status !== 'pass'
      && !(check.status === 'unknown' && check.reviewOnly === true && check.request.confirmed === true)))
    return { advisory: false, text: '检查已过期、存在失败项或判定未通过。先核对并解决，不得绕过检查发布。' }
  if (review?.currentMeasurementsUsable === false)
    return { advisory: true, text: '当前几何或单位未验证，原始判定不能作为本次通过依据。核对输入或说明未验证。' }
  if ((job.baseline || review?.material !== undefined) && !record(review?.material))
    return { advisory: true, text: '材料差分未验证。当前尺寸仅说明所测项目，不能证明保护区域未变。核对对照版本、单位和差分警告，无法确认时说明未验证。' }
  if (judged.some(check => check.reviewOnly === true))
    return { advisory: true, text: '有实测数值吻合但对象未唯一定位的项目。授权保存时可带 inspectionRun=' + job.id + ' 保存待复核版本。列明未验证项，不得称为验收通过。' }
  const text = !judged.length
    ? '本次没有判定项，纯测量不算通过，不要传本次 inspectionRun。若仍有要求判定的尺寸，另行检查；否则按授权继续，无需重复测量。'
    : '仅在用户授权、确认项覆盖完整且为同一 STEP 时发布，带 inspectionRun=' + job.id + '。'
  return { advisory: true, text }
}

/** Advise on this turn's unpublished build in the result itself, without forcing an extra turn. */
export function deliveryHandoff(scope: Scope, pending: Pending, text: string) {
  const input = scope.simulationInput
  if (scope.endStage || (scope.intent && scope.intent !== 'work') || !input || !('build' in input) || input.published) return
  const { poll, run, build } = pending
  if (poll === 'status' ? input.build !== run : poll !== 'inspection' || input.build !== build) return
  const job: unknown = JSON.parse(text)
  if (!record(job) || job.id !== run || job.state !== 'succeeded' || job.publishedRevision) return
  // Suggest a real, unambiguous artifact only when the turn has active visual evidence.
  let view = ''
  if (poll === 'status' && scope.referenceImages?.length && job.baseRevision === scope.target?.revision
    && Array.isArray(job.artifacts)) {
    const steps = job.artifacts.filter(a => record(a) && typeof a.path === 'string' && /\.(?:step|stp)$/i.test(a.path))
    const step = steps[0]
    if (steps.length === 1 && typeof step.hash === 'string' && /^[a-f0-9]{64}$/.test(step.hash)
      && !/[\\:\x00-\x1f]|(^|\/)\.{0,2}(\/|$)/.test(step.path)) {
      const call = { action: 'candidate_views', run, stepPath: step.path }
      view = '若需比对图中细节，可查看本次模型 ' + JSON.stringify(call) + '。优先核对能区分不同设计的局部，位置与形状分开判断。'
    } else if (steps.length > 1) view = '多个 STEP 尚未自动核对。用 status 指定 run 和 primaryModel 检查主件，分件不代表总成。'
  }
  if (poll === 'status') view = candidateWarning(job) + view
  if (scope.intent === 'work') return view || undefined
  const advice = poll === 'inspection' ? inspectionAdvice(job).text : view
  return `本轮构建 ${input.build} 已成功，尚未发布。${advice}仅按用户要求交付。只构建、只检查、禁止发布或等待答复时，到约定阶段即停。需要交付模型时，核对授权及验收条件后继续，不重复构建。`
}

function pollResult(poll: string, run: string, job: Record<string, unknown>, scope: Scope, build?: string): Pending | undefined {
  const { intent, endStage } = scope
  const state = poll === 'optimization_status' ? job.phase : job.state
  if (state === 'succeeded') {
    // Retained images are available for rereads but do not establish this turn's intent.
    const visual = scope.referenceImages?.length
      ? '可用 reference_image 和 candidate_views 比对整体与局部，留意曲面过渡、小件形状、数量、起伏和连接。遮挡处保留未知。' : ''
    if (intent === 'work' && !endStage) {
      if (poll === 'status') {
        const advisory = !staleJob(job)
        const warning = candidateWarning(job)
        return { stage: '核对候选模型', build: run, advisory,
          next: `构建 ${run} 已成功。${warning || '按最新要求核对候选模型，仅在需要时检查 STEP。已获授权且符合要求时继续发布，不重复构建。'}${visual}${advisory ? unpublished : ''}` }
      }
      if (poll === 'inspection' && build) {
        const { advisory, text } = inspectionAdvice(job)
        return { stage: '核对检查结果', build, advisory, ...(advisory && { run }),
          next: `检查 ${run} 已结束。核对构建 ${build} 的覆盖范围和逐项结果。${text}${visual}${advisory ? unpublished : ''}` }
      }
    }
    if ((poll === 'status' || poll === 'inspection' && build) && (endStage === 'thermal' || endStage === 'thermal_inspect')) {
      return { stage: '核对热分析输入', build: build ?? run,
        next: '新构建尚未发布，不能直接作为热分析输入。本轮未获发布授权，登记 blocked 并说明需确认发布新构建后才能继续，禁止改用工作区旧模型。' }
    }
    if (poll === 'status' && endStage === 'inspect') return { stage: '检查候选模型', build: run,
      next: `构建 ${run} 已成功。按要求检查候选 STEP，只报告检查结果，不发布。${visual}` }
    if (poll === 'thermal_inspection' && endStage === 'thermal') return { stage: '核对热分析条件',
      next: `检查 ${run} 已结束。按任务要求核对表面和边界条件，验证后再提交热分析。` }
    return
  }
  if (state === 'failed' && poll === 'status') return {
    stage: '诊断构建失败', next: `核对构建 ${run} 失败原因。在用户指定范围内修正可恢复的问题后再构建，不重放原请求。无法继续时说明阻塞原因。`,
  }
  if (state === 'completed' || state === 'no_improvement' || state === 'unverified'
    || state === 'cancelled' || state === 'interrupted' || state === 'failed') return
  const query = poll === 'parametric' ? `parametric 核对 job.id=${run}` : `${poll} run=${run}`
  return { stage: '查询任务进度', poll, run, ...(build && { build }),
    next: `已有任务，只用 cad_part ${query} 查询状态。等待终态，禁止重复提交、重启或发布。` }
}

/**
 * Update only the selected part's current task. Unrelated reads cannot finish a run or reset its retry budget.
 * @param scope - current user instruction and target.
 * @param exec - settled execution, including the request's run ID.
 * @param result - final outcome after approval and tool policies.
 * @param recovery - executor evidence distinguishing pre-dispatch errors from uncertain writes.
 */
export function observeCadResult(scope: Scope, exec: ToolExecution, result: ToolExecutionResult, recovery?: Recovery) {
  if (scope.reviewing || scope.target?.dirty) return
  if (exec.signal.aborted || result.concludesTurn
    || ((exec.name === 'cad_part' || exec.name === 'catpart_export' || exec.name === 'catia_tools') && result.isError && result.error.info?.code === 'APPROVAL_REJECTED')) {
    scope.pausedByUser = true
    scope.paused = true
    return
  }
  const question = exec.name === 'ask_user_question'
  if (question && result.isError && ['INVALID_ARGS', 'BAD_QUESTION_ID', 'EMPTY_QUESTIONS'].includes(result.error.info?.code ?? '')) return
  if (question && (result.isError || !answered(result.value))) {
    scope.pausedByUser = true
    scope.paused = true
    return
  }
  if (question) resume(scope)
  // A generic answer or documentation lookup alone is not a modeling request.
  if (question || (!result.isError && readsCadGuide(exec))) {
    if (scope.paused) return
    if (scope.intent && scope.intent !== 'work') return
    if (scope.pending || scope.repairPrompt || (!scope.target && !scope.canCreate)) return
    const evidence = question ? 'answered' : 'guide'
    if (scope.preparation && scope.preparation !== evidence) {
      delete scope.preparation
      scope.pending = {
        stage: '核对已答复的要求', advisory: true,
        next: '用户已回答。请根据最新要求和工具记录核对进度。若还有已委托的操作，使用答复继续；仅查询、要求暂停或已完成时直接答复。阅读资料不能证明模型已修改。',
      }
    } else {
      scope.preparation = evidence
    }
    return
  }
  if (exec.name !== 'cad_part' || !record(exec.arguments)) return
  const { action, run, intent, endStage } = exec.arguments
  if (typeof action !== 'string') return
  const pending: Pending | undefined = scope.pending
  const submitted = action === 'inspect' ? inspectionPin(exec.arguments) : undefined
  if (submitted && typeof recovery === 'object' && 'action' in recovery)
    recovery = { ...recovery, inspection: submitted }
  if (result.isError) {
    if (typeof recovery === 'object' && 'action' in recovery) {
      rememberWrite(scope, recovery)
      return
    }
    if (recovery === 'read') return
    if (recovery === 'missing' || recovery === 'conflict') {
      if (recovery === 'missing' || !pending?.poll) delete scope.pending
      return
    }
    if (result.error.info?.code === 'INVALID_ARGS') recovery = correction
    if (!recovery) scope.paused = true
    else if (!pending?.poll && (pending || polls[action] || ['publish', 'edit_cell', 'insert_cell', 'run_cells', 'save_assembly'].includes(action))) {
      scope.pending = recovery
    }
    return
  }
  if (action === 'task') {
    delete scope.preparation
    if (intent !== 'work' && intent !== 'blocked' && intent !== 'read_only') return
    scope.intent = intent
    if (!pending?.poll) delete scope.pending
    if (intent === 'work') {
      resume(scope)
      const stage = endStages.find(stage => stage === endStage)
      if (stage) scope.endStage = stage
      else delete scope.endStage
      const input = currentBuild(scope)
      if (!scope.pending && input?.succeeded && !input.published) {
        if (stage === 'inspect' && input.inspected) return
        const next = pollResult('status', input.build, { state: 'succeeded' }, scope)
        if (next) scope.pending = next
        return
      }
      scope.pending ??= { stage: '执行 CAD 任务', next: '按已登记的用户要求继续执行，查阅资料后完成操作并验证结果。' }
    }
    return
  }
  if (action === 'create' || action === 'choose') {
    if (!scope.target) scope.paused = true
    else if (action === 'choose') scope.pending = { stage: '核对修改目标', next: '用户已确认选择已有零件。核对入口并仅按用户要求继续。' }
    else scope.pending = { stage: '建模', next: '用户已确认创建，继续在返回的新零件上建模。' }
    return
  }
  if (['template', 'edit_cell', 'insert_cell', 'run_cells'].includes(action)) {
    resume(scope)
    delete scope.preparation
    const ran = action === 'run_cells'
    if (scope.intent === 'work' && (!ran || !scope.endStage)) {
      if (ran) {
        const advisory = cellsSettled(result.value)
        scope.pending = { stage: '核对参数化交付', advisory,
          next: '核对单元运行结果，按用户最新要求完成交付。仅在获授权且结果符合要求时发布，不重复运行。' + (advisory ? unpublished : '') }
      } else scope.pending = { stage: '核对参数化修改', next: '单元已保存，尚未运行。按用户要求完成剩余修改，需要验证时用 run_cells 运行。不要重复保存。' }
    } else delete scope.pending
    return
  }
  if (action === 'publish' || action === 'save_assembly' || action === 'restore_assembly'
    || action === 'thermal_publish' || action.endsWith('_cancel')) {
    delete scope.preparation
    delete scope.pending
    return
  }
  const unknown: Uncertain | undefined = scope.unknownWrites && [...scope.unknownWrites.values()].find(write =>
    write.check === action && (!write.run || write.run === run))
  const checking = unknown !== undefined
  const poll = checking ? action : polls[action] ?? pending?.poll
  if (!poll || (!checking && !polls[action] && (action !== poll || (poll !== 'parametric' && pending?.run !== run)))) return
  if (!record(result.value) || typeof result.value.result !== 'string') return
  let value: unknown
  try { value = JSON.parse(result.value.result) } catch {
    // A successful HTTP response without a usable run record cannot authorize another write.
    if (typeof recovery === 'object' && 'action' in recovery) rememberWrite(scope, recovery)
    else scope.paused = true
    return
  }
  if (unknown && !polls[unknown.action] && !unknown.action.endsWith('_cancel')) {
    const key = writeKey(unknown.action, unknown.run)
    const cells = record(value) ? value.cells : value
    const verified = action === 'cells' ? Array.isArray(cells)
      : action === 'parametric' ? record(value) && (unknown.action === 'start' ? record(value.kernel) : value.exists === true)
      : action === 'assembly' ? record(value) && typeof value.etag === 'string'
      : action === 'relations' ? record(value) && typeof value.version === 'number'
      : action === 'optimization_deliveries' ? Array.isArray(value) && value.some(item => record(item)
        && item.taskId === run && typeof item.createdAt === 'string' && Date.parse(item.createdAt) >= unknown.since)
      : record(value) && value.id === run && typeof value.publishedRevision === 'string' && !!value.publishedRevision
        && (action === 'thermal_status' || value.publishedRevision === scope.target?.revision)
    if (!verified) return
    scope.unknownWrites?.delete(key)
    if (action === 'cells' || unknown.action === 'template') scope.simulationInput = { notebook: true }
    if (unknown.action === 'publish' && unknown.run) scope.simulationInput = { build: unknown.run, published: true }
    if (!pending?.poll && scope.intent === 'work') scope.pending = { stage: '核对操作结果', advisory: true,
      next: `已读取 ${action}。请对照 ${unknown.action} 的请求核对实际结果，仅继续未完成的部分，不要重放已生效的操作。` }
    return
  }
  const job = action === 'parametric' && record(value) ? value.job : value
  const pin = action === 'inspect' ? submitted : checking ? unknown.inspection : pending?.inspection
  if (checking) {
    if (!record(job) || (action !== 'parametric' && job.id !== run)
      || (action === 'inspection' && !pin)
      || (!unknown.run && (typeof job.createdAt !== 'string' || !(Date.parse(job.createdAt) >= unknown.since)))
      || (action === 'status' && (job.source !== unknown.source || job.baseRevision !== scope.target?.revision))) return
  } else if (action === poll && (!record(job) || job.id !== pending?.run)) return
  if (!record(job) || typeof job.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(job.id)) {
    if (typeof recovery === 'object' && 'action' in recovery) rememberWrite(scope, recovery)
    else scope.paused = true
    return
  }
  if (poll === 'inspection' && pin && (action === 'inspection' || job.source !== undefined) && !matchesInspection(job, pin)) {
    if (action === 'inspect' && typeof recovery === 'object' && 'action' in recovery) rememberWrite(scope, recovery)
    return
  }
  if (checking) {
    if (unknown.action.endsWith('_cancel') && typeof (action === 'optimization_status' ? job.phase : job.state) !== 'string') return
    scope.unknownWrites?.delete(writeKey(unknown.action, unknown.run))
    if (action === 'status') scope.simulationInput = { build: job.id, published: false }
  }
  // A matching poll can recover a tool error, but cannot undo a user pause.
  if (polls[action] || !scope.pausedByUser) resume(scope)
  const build = action === 'inspect' ? (typeof run === 'string' ? run : undefined)
    : action === 'inspection' ? (pin ? pin.build : pending?.build) : undefined
  const next = pollResult(poll, job.id, job, scope, build)
  if (next?.poll === 'inspection' && pin && record(job.source) && typeof job.source.sha256 === 'string')
    next.inspection = { ...pin, hash: job.source.sha256 }
  const input = currentBuild(scope)
  if (poll === 'status' && input && input.build === job.id)
    input.succeeded = job.state === 'succeeded'
  // An inspect-only task ends with a current report, even if its verdict prevents publication.
  if (poll === 'inspection' && input && input.build === build) {
    input.inspected = job.state === 'succeeded' && !staleJob(job)
    // Reuse only a face catalog returned to this turn for the exact current build.
    if (pin && pin.build === build && !input.published && input.inspected && job.stale === false
      && record(job.source) && typeof job.source.sha256 === 'string'
      && record(job.result) && record(job.result.features) && Array.isArray(job.result.features.faces) && job.result.features.faces.length)
      input.faceCatalog = { path: pin.path, hash: job.source.sha256 }
    else if (!input.inspected) delete input.faceCatalog
  }
  if (next?.poll && action === poll && result.value.handoff) next.polled = true
  delete scope.preparation
  if (next) scope.pending = next
  else delete scope.pending
}

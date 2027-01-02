/** Chat access to the separately installed CATIA Use provider. */
import type { Context } from '@deepseek-ai/cordis'
import { caStudioFetch, cadReferenceDenial, cadScopes, readTarget } from '@deepseek-ai/dsh-castudio-context'
import { defineTool } from '@deepseek-ai/dsh-tools'

const provider = 'coserve-catia'
const pluginPath = '/api/native-plugins/' + provider
const listAgain = '先用 catpart_export action=actions 和当前已发布的 stepPath 查询，再按返回的 action 和 method 操作。'
const uncertain = 'CATIA 创建结果未确认。先用 cad_part action=files 核对 exports/CATPart，勿重复提交。'
type Offer = { id: string; token: string; parameters: Record<string, number> }
type Menu = { revision: string; version: number; stepPath: string; offers: Offer[] }

type Scope = NonNullable<ReturnType<typeof cadScopes.get>>

function requireMutation(scope: Scope, writing: WeakSet<object>) {
  const denial = cadReferenceDenial(scope)
  if (denial) throw new Error(denial)
  if (scope.intent === 'read_only' || scope.intent === 'blocked' || scope.reviewing || scope.endStage ||
      scope.creation === 'conflict' || scope.paused || scope.pending?.poll || scope.unknownWrites?.size ||
      scope.repairPrompt || writing.has(scope) || (scope.simulationInput && 'build' in scope.simulationInput && !scope.simulationInput.published))
    throw new Error('当前任务不允许写入或有未完成操作。请核对授权、构建和发布状态，勿绕过限制。')
}

/** Register silent CATPart export and independent visible CATIA sessions.
 * @param ctx - plugin owner
 * @param origin - Studio loopback origin
 * @param stateTimeoutMs - binding check deadline
 * @param writing - shared with cad_part model writes
 */
export function registerCatiaTool(ctx: Context, origin: string, stateTimeoutMs: number, writing: WeakSet<object>) {
  const menus = new WeakMap<object, Menu>()
  const unresolved = new WeakSet<object>()
  ctx.tools.register(defineTool({
    name: 'catpart_export',
    description: 'Silently export the selected published STEP to a new project CATPart. Status checks plugin installation only. Call actions with stepPath from cad_part features, then create with an offered method. Never reads an active document. For direct modeling in a new visible window use catia_tools.',
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'actions', 'create'] },
      stepPath: { type: 'string', description: 'Exact published STEP path for actions and create.' },
      method: { type: 'string', description: 'For create only. Copy an offered method from actions. Use the offered defaults.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.result }],
    },
    execute: async ({ action, stepPath, method }, exec) => {
      const session = exec.agent?.session
      const scope = session && cadScopes.get(session)
      if (!session || !scope?.project) throw new Error('请在已连接的 CAD 项目会话中调用 catpart_export。')
      const request = async (path: string, body?: object) => {
        const response = await caStudioFetch(origin, path, {
          method: body ? 'POST' : 'GET', body, signal: exec.signal, timeoutMs: 300_000,
        })
        if (!response.ok) throw new Error((await response.text()).slice(0, 1024))
        return response.json()
      }
      if (action !== 'create' && method !== undefined) throw new Error('仅 create 使用 method。')
      if (action === 'status') {
        if (stepPath !== undefined) throw new Error('status 不接受路径。')
        const { installed, enabled, version } = await request(pluginPath)
        return { result: JSON.stringify({ installed, enabled, version,
          ...(!installed || !enabled ? { next: 'CATIA Use 插件未安装或未启用，无法静默导出。' } : {}) }) }
      }
      const referenceDenial = cadReferenceDenial(scope)
      if (referenceDenial) throw new Error(referenceDenial)
      const target = scope.target
      if (!target) throw new Error('静默导出需要选中已发布的写入目标。直接在新可见窗口建模用 catia_tools，无需项目零件。')
      if (!target.revision) throw new Error('当前零件尚未发布。请先用 cad_part 建模、验证并发布，勿重复新建零件。')
      if (!stepPath || !/\.st(?:e)?p$/i.test(stepPath) || /[\\:\x00-\x1f]|(^|\/)\.{0,2}(\/|$)/.test(stepPath))
        throw new Error('请从 cad_part action=features 的 models 中选取已发布 STEP 的相对路径 stepPath。')
      const sessionId = String(session.id)
      const current = await readTarget(origin, scope.project, sessionId, exec.signal, stateTimeoutMs)
      if (cadScopes.get(session) !== scope || scope.target !== target || current?.id !== target.id ||
        current.partId !== target.partId || current.revision !== target.revision || current.relationVersion === undefined || current.dirty || target.dirty)
        throw new Error('目标、修订已变化或有未保存草稿。请先核对工作台。')
      const base = '/api/projects/' + encodeURIComponent(target.id) + '/native-export'
      const version = current.relationVersion
      const chatTarget = { sessionId, partId: target.partId, baseRevision: target.revision, version }
      if (action === 'actions') {
        menus.delete(scope)
        const { offers, warnings } = await request(base + '/catia-actions', { path: stepPath, chatTarget })
        const choices: Offer[] = []
        const operations = []
        for (const item of offers) {
          if (item.id === 'rebuild-net' || item.provider !== provider || item.format !== 'CATPart' || item.source !== true || !item.token || item.groups?.length) continue
          const parameters: Record<string, number> = {}
          for (const field of item.fields ?? []) parameters[field.name] = field.initial
          choices.push({ id: item.id, token: item.token, parameters })
          operations.push({ action: 'create', method: item.id, stepPath,
            label: item.label, detail: item.detail, caution: item.caution, parameters })
        }
        menus.set(scope, { revision: target.revision, version, stepPath, offers: choices })
        return { result: JSON.stringify({ revision: target.revision, operations, warnings,
          next: choices.length ? '按用户要求选择一项，仅传 action、method、stepPath。转述限制和警告。' : '没有可用操作。用 catpart_export status 检查插件并报告警告，勿改用其他导出方式。' }) }
      }
      requireMutation(scope, writing)
      if (unresolved.has(scope)) throw new Error(uncertain)
      const menu = menus.get(scope)
      const offer = menu?.offers.find(item => item.id === method)
      if (!menu || menu.revision !== target.revision || menu.version !== version || menu.stepPath !== stepPath || !offer)
        throw new Error(listAgain)
      menus.delete(scope)
      writing.add(scope)
      let rejected = false
      try {
        const response = await caStudioFetch(origin, base, { method: 'POST', signal: exec.signal, timeoutMs: 300_000,
          body: { provider, action: offer.id, path: stepPath, parameters: offer.parameters, token: offer.token, chatTarget } })
        if (!response.ok) {
          const reason = (await response.text()).slice(0, 1024)
          rejected = response.status >= 400 && response.status < 500 && response.status !== 408
          throw new Error(rejected ? reason + ' ' + listAgain : reason)
        }
        const saved = await response.json()
        if (response.status !== 201 || typeof saved.path !== 'string' ||
            !/^exports\/CATPart\/\d+\/[^/\\:\x00-\x1f]+\.CATPart$/.test(saved.path)) throw new Error('缺少有效 CATPart 保存路径。')
        if (scope.pending?.stage === '执行 CAD 任务') delete scope.pending
        return { result: JSON.stringify({ path: saved.path, revision: target.revision, stepPath, requestedMethod: method,
          method: saved.method, historyWarning: saved.historyWarning, boundaryVerification: saved.boundaryVerification,
          samplingTolerance: saved.samplingTolerance, originalDocumentChanged: false }) }
      } catch (error) {
        if (rejected) throw error
        unresolved.add(scope)
        throw new Error(uncertain + ' ' + (error instanceof Error ? error.message : String(error)), { cause: error })
      } finally {
        writing.delete(scope)
      }
    },
  }))

  const windows = new WeakMap<object, Set<string>>()
  ctx.tools.register(defineTool({
    name: 'catia_tools',
    description: 'Interactive CATIA only. Use status to list this chat’s windows. Create an independent part with create or assembly with create_product. Never attach to the user’s own window. No STEP needed. Use catpart_export for silent conversion. Inspect before edits. Save to a new project CATPart or CATProduct only when requested. Keep linked parts for assemblies. Release detaches without saving or closing.',
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'create', 'create_product', 'pad', 'pocket', 'shaft', 'groove', 'hole', 'adjust', 'edges', 'fillet', 'chamfer',
        'mirror', 'rect_pattern', 'circular_pattern', 'create_parameter', 'bind_parameter', 'set_parameter',
        'surface_extrude', 'surface_loft', 'surface_move', 'surface_revolve', 'surface_offset', 'surface_split', 'surface_join', 'surface_fill',
        'insert_component', 'move_component', 'constrain', 'edit_constraint', 'remove_constraint', 'inspect', 'view', 'fit', 'save', 'release'] },
      windowId: { type: 'string', description: 'Required except for status and creation. Copy from the intended window in status.' },
      newWindow: { type: 'boolean', description: 'Set true only for intentional additional windows on create or create_product.' },
      shape: { type: 'string', enum: ['rectangle', 'circle', 'profile', 'slot'], description: 'Pad along the positive plane normal or pocket opposite it. Center rectangles, circles and slots on the sketch origin.' },
      length: { type: 'number', description: 'Slot overall length in mm, greater than width.' },
      orientation: { type: 'number', description: 'Slot angle in degrees from local u toward v, default 0.' },
      edgeSet: { type: 'string', description: 'For fillet or chamfer, copy from a fresh edges result for this part.' },
      edgeIds: { type: 'array', items: { type: 'integer' }, description: 'One to 128 distinct IDs from edges. Match geometry before choosing.' },
      distance: { type: 'number', description: 'Chamfer size or assembly plane offset in mm. Signed for surface_offset.' },
      points: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: 'XYZ points in mm. An open spline for surface_extrude or surface_revolve. For surface_fill supply ordered polygon vertices without repeating the first.' },
      axis: { type: 'string', enum: ['X','Y','Z'], description: 'Global axis for surface_revolve. For rect_pattern use X or Y as the first direction.' },
      count: { type: 'integer', description: 'Pattern instance count including the seed. 2–128. Set featureId to the seed. For circular_pattern specify angular step about global Z.' },
      spacing: { type: 'number', description: 'First direction spacing in mm for rect_pattern.' },
      secondCount: { type: 'integer', description: 'Optional rect_pattern instance count along the other XY axis. Include secondSpacing. At most 256 total instances.' },
      secondSpacing: { type: 'number', description: 'Second direction spacing in mm.' },
      parameterId: { type: 'integer', description: 'Named parameter ID from inspect. Use bind_parameter to drive a feature or set_parameter to update the parameter.' },
      unit: { type: 'string', enum: ['mm','deg'], description: 'Unit for create_parameter.' },
      dimension: { type: 'string', enum: ['depth','diameter','angle'], description: 'bind_parameter target on featureId. Use a parameter with matching units. The formula can change the feature.' },
      value: { type: 'number', description: 'Positive parameter value in mm or degrees.' },
      expectedValue: { type: 'number', description: 'For bind_parameter use the current feature dimension. For set_parameter use the current parameter value.' },
      direction: { type: 'array', items: { type: 'number' }, description: 'surface_extrude unit vector. Supply positive depth in mm.' },
      sections: { type: 'array', items: { type: 'array', items: { type: 'array', items: { type: 'number' } } }, description: 'surface_loft 2–16 open spline sections in consistent order, each 2–128 XYZ points in mm.' },
      surfaceId: { type: 'integer', description: 'Source surface from inspect for a station move, offset, split or join.' },
      otherSurfaceId: { type: 'integer', description: 'Another adjoining surface for surface_join.' },
      offset: { type: 'number', description: 'Signed cutting plane displacement in mm for surface_split, zero at origin.' },
      side: { type: 'integer', description: 'surface_split keeps the positive normal side for 1 or negative for -1. XY points along +Z, YZ along +X and ZX along +Y.' },
      sectionIndex: { type: 'integer', description: '1-based spline section, 1 for extruded surfaces.' },
      pointIndex: { type: 'integer', description: '1-based point in the section.' },
      expectedPoint: { type: 'array', items: { type: 'number' }, description: 'surface_move current XYZ from inspect.' },
      point: { type: 'array', items: { type: 'number' }, description: 'surface_move new XYZ in mm.' },
      partPath: { type: 'string', description: 'insert_component on a product window. Use the relative CATPart path returned by save in this chat.' },
      componentId: { type: 'integer', description: 'Occurrence ID from product inspect for move_component or constrain.' },
      constraintType: { type: 'string', enum: ['fix','coincidence','offset','parallel','perpendicular','angle'], description: 'Fix takes one component. Others pair local planes on two occurrences. Add distance for offset or degrees for angle. CATIA chooses a solution. Inspect all component poses after solving.' },
      otherComponentId: { type: 'integer', description: 'Second occurrence for a two-plane assembly constraint.' },
      otherPlane: { type: 'string', enum: ['XY','YZ','ZX'], description: 'Local origin plane on otherComponentId.' },
      constraintId: { type: 'integer', description: 'ID from inspect. For edit_constraint send one old/new distance or angle pair. Only remove_constraint on explicit request. Include constraintType and current expectedDistance or expectedAngle where applicable.' },
      expectedPose: { type: 'array', items: { type: 'number' }, description: 'move_component current 12 numbers from product inspect.' },
      position: { type: 'array', items: { type: 'number' }, description: 'insert_component or move_component absolute translation [x,y,z] in mm.' },
      rotation: { type: 'array', items: { type: 'number' }, description: 'Absolute extrinsic XYZ rotation [rx,ry,rz] in degrees.' },
      plane: { type: 'string', enum: ['XY', 'YZ', 'ZX'], description: 'Pad or pocket sketch plane (default XY), mirror plane for the current body, surface_split plane or local origin plane on componentId. Normals are +Z, +X, +Y respectively.' },
      profile: {
        type: 'array', items: { type: 'array', items: { type: 'number' } },
        description: 'For shape=profile or shaft. 3–128 rows in mm. [u,v] starts a line to the next vertex, [u,v,midU,midV] starts an arc through the midpoint to the next vertex. Auto-closes, omit the repeated first vertex. Shaft uses [axialZ,radius] with nonnegative radii including arc midpoints.',
      },
      width: { type: 'number', description: 'Positive rectangle or slot width in mm.' },
      height: { type: 'number', description: 'Positive rectangle height in mm.' },
      radius: { type: 'number', description: 'Positive circle or fillet radius in mm.' },
      x: { type: 'number', description: 'Global X in mm. Sketch origin defaults to 0. Required for hole center.' },
      y: { type: 'number', description: 'Global Y in mm. Sketch origin defaults to 0. Required for hole center.' },
      z: { type: 'number', description: 'Global Z in mm. Sketch origin defaults to 0. Required for hole center.' },
      depth: { type: 'number', description: 'Positive depth in mm for pad, pocket or blind hole. Omit for a through-all hole. Pair with expectedDepth for adjust.' },
      diameter: { type: 'number', description: 'Positive diameter in mm for a native XY hole along -Z. Pair with expectedDiameter for adjust.' },
      angle: { type: 'number', description: 'Degrees. For shaft or groove revolve [axialZ,radius] about global Z. For surface_revolve use the specified axis. For circular_pattern give the step, not the span. Assembly angle must be between 0 and 180, exclusive.' },
      featureId: { type: 'integer', description: 'Feature ID from inspect for adjust, a pattern seed or bind_parameter. For adjust supply exactly one old/new dimension pair.' },
      expectedDepth: { type: 'number', description: 'Current pad, pocket or blind hole depth in mm from inspect.' },
      expectedDiameter: { type: 'number', description: 'Current hole diameter in mm from inspect.' },
      expectedAngle: { type: 'number', description: 'Current rotation, circular step or assembly angle in degrees from inspect.' },
      expectedWidth: { type: 'number', description: 'Current rectangular sketch width in mm.' },
      expectedHeight: { type: 'number', description: 'Current rectangular sketch height in mm.' },
      expectedRadius: { type: 'number', description: 'Current circle or fillet radius in mm.' },
      expectedDistance: { type: 'number', description: 'Current chamfer size or assembly offset in mm.' },
      expectedCount: { type: 'integer', description: 'Current pattern instance count along the main direction.' },
      expectedSpacing: { type: 'number', description: 'Current rectangular pattern spacing in mm.' },
      view: { type: 'string', enum: ['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric'], description: 'Required for view.' },
      name: { type: 'string', description: 'For create_parameter start with a Latin letter and use letters, digits or underscores, max 48. For save use a 1–60 character filename stem without path or extension.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.result }],
    },
    execute: async (args, exec) => {
      const session = exec.agent?.session
      const scope = session && cadScopes.get(session)
      if (!session || !scope?.project) throw new Error('catia_tools 需要已连接的 CAD 项目会话，无需选中零件。')
      const { action, windowId, shape } = args
      const fields = ['action']
      if (action === 'create' || action === 'create_product') fields.push('newWindow')
      else if (action !== 'status') {
        if (!windowId || !windows.get(session)?.has(windowId))
          throw new Error('请先用 catia_tools status 核对本会话的 windowId，勿使用其他窗口。')
        fields.push('windowId')
      }
      if (action === 'pad' || action === 'pocket') {
        if (!shape) throw new Error('请指定 shape 为 rectangle、circle、slot 或 profile。')
        fields.push('shape', 'plane', 'x', 'y', 'z', 'depth')
        if (shape === 'rectangle') fields.push('width', 'height')
        else if (shape === 'slot') fields.push('width', 'length', 'orientation')
        else fields.push(shape === 'circle' ? 'radius' : 'profile')
      }
      if (action === 'shaft' || action === 'groove') fields.push('profile', 'angle')
      if (action === 'mirror') fields.push('plane')
      if (action === 'rect_pattern') {
        fields.push('featureId', 'axis', 'count', 'spacing')
        if (args.secondCount !== undefined || args.secondSpacing !== undefined) fields.push('secondCount', 'secondSpacing')
      }
      if (action === 'circular_pattern') fields.push('featureId', 'count', 'angle')
      if (action === 'create_parameter') fields.push('name', 'unit', 'value')
      if (action === 'bind_parameter') fields.push('parameterId', 'featureId', 'dimension', 'expectedValue')
      if (action === 'set_parameter') fields.push('parameterId', 'expectedValue', 'value')
      if (action === 'fillet' || action === 'chamfer') fields.push('edgeSet', 'edgeIds', action === 'fillet' ? 'radius' : 'distance')
      if (action === 'surface_extrude') fields.push('points', 'direction', 'depth')
      if (action === 'surface_loft') fields.push('sections')
      if (action === 'surface_move') fields.push('surfaceId', 'sectionIndex', 'pointIndex', 'expectedPoint', 'point')
      if (action === 'surface_revolve') fields.push('points', 'axis', 'angle')
      if (action === 'surface_offset') fields.push('surfaceId', 'distance')
      if (action === 'surface_join') fields.push('surfaceId', 'otherSurfaceId')
      if (action === 'surface_split') fields.push('surfaceId', 'plane', 'offset', 'side')
      if (action === 'surface_fill') fields.push('points')
      if (action === 'insert_component') fields.push('partPath', 'position', 'rotation')
      if (action === 'move_component') fields.push('componentId', 'expectedPose', 'position', 'rotation')
      if (action === 'constrain') {
        fields.push('constraintType', 'componentId')
        if (args.constraintType !== 'fix') fields.push('plane', 'otherComponentId', 'otherPlane')
        if (args.constraintType === 'offset') fields.push('distance')
        if (args.constraintType === 'angle') fields.push('angle')
      }
      if (action === 'edit_constraint') {
        fields.push('constraintId')
        if (args.distance !== undefined) fields.push('distance', 'expectedDistance')
        else fields.push('angle', 'expectedAngle')
      }
      if (action === 'remove_constraint') {
        fields.push('constraintId', 'constraintType')
        if (args.constraintType === 'offset') fields.push('expectedDistance')
        if (args.constraintType === 'angle') fields.push('expectedAngle')
      }
      if (fields.includes('profile')) {
        const rows = args.profile
        if (!rows || rows.length < 3 || rows.length > 128 || rows.some(row => row.length !== 2 && row.length !== 4))
          throw new Error('profile 需要 3 至 128 行，每行传 [u,v] 或 [u,v,midU,midV]。')
        const first = rows[0]!
        const last = rows[rows.length - 1]!
        if (first[0] === last[0] && first[1] === last[1]) throw new Error('profile 自动闭合，末尾请省略重复的起点。')
        if ((action === 'shaft' || action === 'groove') && rows.some(row => row[1]! < 0 || (row.length === 4 && row[3]! < 0)))
          throw new Error('shaft 轮廓按 [轴向 Z, 半径] 排列，顶点和圆弧中点的半径均不能为负。')
      }
      if (action === 'hole') {
        if (args.x === undefined || args.y === undefined || args.z === undefined) throw new Error('hole 需要中心坐标 x、y、z。')
        fields.push('x', 'y', 'z', 'diameter')
        if (args.depth !== undefined) fields.push('depth')
      }
      if (action === 'adjust') {
        const pairs = [['expectedDepth', 'depth'], ['expectedDiameter', 'diameter'], ['expectedAngle', 'angle'],
          ['expectedWidth', 'width'], ['expectedHeight', 'height'], ['expectedRadius', 'radius'],
          ['expectedDistance', 'distance'], ['expectedCount', 'count'], ['expectedSpacing', 'spacing']] as const
        const selected = pairs.filter(([expected, value]) => args[expected] !== undefined || args[value] !== undefined)
        if (selected.length !== 1) throw new Error('adjust 仅接受一组尺寸。先 inspect，再传 featureId 及一项尺寸的原值和新值。')
        fields.push('featureId', ...selected[0]!)
      }
      if (action === 'view') {
        if (!args.view) throw new Error('view 需要指定视角。')
        fields.push('view')
      }
      if (action === 'save') {
        if (!args.name || args.name.trim() !== args.name || !/^[\p{L}\p{N} _-]{1,60}$/u.test(args.name))
          throw new Error('save 的 name 仅允许 1 至 60 个字母、数字、空格、下划线或连字符，禁止首尾空格、路径和扩展名。')
        fields.push('name')
      }
      for (const key of Object.keys(args)) {
        if (!fields.includes(key)) throw new Error(`catia_tools ${action} 不接受 ${key}。`)
      }
      for (const key of fields) {
        if (args[key as keyof typeof args] === undefined && !['newWindow', 'x', 'y', 'z', 'orientation'].includes(key) &&
            !(key === 'plane' && (action === 'pad' || action === 'pocket')))
          throw new Error(`catia_tools ${action} 需要 ${key}。先用 inspect 核对目标和原值。`)
      }
      for (const key of ['width', 'height', 'radius', 'featureId', 'depth', 'expectedDepth', 'diameter', 'expectedDiameter', 'angle', 'expectedAngle',
        'count', 'spacing', 'secondCount', 'secondSpacing', 'expectedWidth', 'expectedHeight', 'expectedRadius', 'expectedCount', 'expectedSpacing', 'expectedDistance', 'value', 'expectedValue'] as const) {
        if (fields.includes(key) && (args[key] === undefined || args[key] <= 0))
          throw new Error(`catia_tools ${action} 需要正数 ${key}。`)
      }
      if ((args.angle !== undefined && args.angle > 360) || (args.expectedAngle !== undefined && args.expectedAngle > 360))
        throw new Error('旋转角度必须大于 0 且不超过 360 度。')
      const mutation = action !== 'status' && action !== 'inspect' && action !== 'edges'
      if (mutation) {
        requireMutation(scope, writing)
        if (scope.pending && !scope.pending.advisory && scope.pending.stage !== '执行 CAD 任务')
          throw new Error('请先完成当前 CAD 操作。' + scope.pending.next)
        writing.add(scope)
      }
      try {
        const response = await caStudioFetch(origin, '/api/projects/' + encodeURIComponent(scope.project) + '/catia-tools', {
          method: 'POST', body: { sessionId: String(session.id), ...args }, signal: exec.signal, timeoutMs: 300_000,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 1024)}`)
        const data = await response.json()
        if (action === 'status' && Array.isArray(data.windows)) {
          const ids = new Set<string>()
          for (const row of data.windows) {
            if (typeof row?.windowId !== 'string' || !row.windowId || ids.has(row.windowId)) throw new Error('窗口列表无效。')
            ids.add(row.windowId)
          }
          windows.set(session, ids)
        } else if (action === 'status' && data.connected === false) windows.delete(session)
        else {
          if (typeof data.windowId !== 'string' || !data.windowId.trim() || (windowId && data.windowId !== windowId))
            throw new Error('返回的 CATIA 窗口标识缺失或不匹配。')
          if (action === 'save' && (typeof data.path !== 'string' || !/\.CAT(?:Part|Product)$/i.test(data.path)))
            throw new Error('未收到有效的 CATPart 或 CATProduct 保存路径。')
          const ids = windows.get(session) ?? new Set<string>()
          if (action === 'release') ids.delete(data.windowId)
          else ids.add(data.windowId)
          windows.set(session, ids)
        }
        if (mutation && scope.pending?.stage === '执行 CAD 任务') delete scope.pending
        return { result: JSON.stringify(data) }
      } catch (error) {
        const next = action === 'save' ? '请先核对项目中的保存结果，勿重复保存。'
          : action === 'status' ? '无法确认独立窗口状态，停止操作。'
          : '先用 catia_tools status 核对窗口，已连接时用 inspect 核对结果，勿重复提交或操作用户窗口。'
        throw new Error(`catia_tools ${action} 结果未确认。${next} ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      } finally {
        if (mutation) writing.delete(scope)
      }
    },
  }))
}

import { tr } from '../shared/i18n.js';
import { HttpError } from './storage.js';

function invalid(): never {
  throw new HttpError(400, tr('请核对 CATIA 操作和尺寸。', 'Check the CATIA action and dimensions.'));
}

function vector(value:unknown, size=3): value is number[] {
  return Array.isArray(value) && value.length===size && value.every(Number.isFinite);
}

function spline(points:unknown) {
  if (!Array.isArray(points) || points.length<2 || points.length>128) invalid();
  let last:number[]|undefined;
  for (const point of points) {
    if (!vector(point) || point.every((v,i)=>v===last?.[i])) invalid();
    last=point;
  }
  if (last?.every((v,i)=>v===points[0][i])) invalid();
}

function checkProfile(profile: unknown, shaft: boolean): void {
  if (!Array.isArray(profile) || profile.length < 3 || profile.length > 128) invalid();
  for (const row of profile) {
    if (!Array.isArray(row) || (row.length !== 2 && row.length !== 4)) invalid();
    for (const coordinate of row) if (!Number.isFinite(coordinate)) invalid();
    if (shaft && (row[1] < 0 || (row.length === 4 && row[3] < 0))) invalid();
  }
  for (const [index, row] of profile.entries()) {
    const [u, v, midU, midV] = row;
    const [nextU, nextV] = profile[(index + 1) % profile.length];
    if (u === nextU && v === nextV) invalid();
    if (row.length !== 4) continue;
    const a = midU - u, b = midV - v, c = nextU - u, d = nextV - v;
    const det = 2 * (a * d - b * c);
    if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) invalid();
    if (!shaft) continue;

    // The circle's lowest point belongs to this arc only on the through point's side of the chord.
    const m2 = a * a + b * b, end2 = c * c + d * d;
    const centerU = (d * m2 - b * end2) / det;
    const centerV = (a * end2 - c * m2) / det;
    const bottom = centerV - Math.hypot(centerU, centerV);
    if (!Number.isFinite(bottom) || (v + bottom < -1e-9 && Math.sign(centerU * d - bottom * c) === Math.sign(det))) invalid();
  }
}

/**
 * Validate one project-scoped CATIA request without changing the caller's payload.
 * @param value - JSON request body.
 * @returns Session identity and the allowlisted command, leaving omitted defaults to the provider.
 * @throws HttpError with status 400 for an invalid request.
 */
export function interactiveCommand(value: unknown): { sessionId: string; command: Record<string, unknown> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const { sessionId, ...command } = value as Record<string, unknown>;
  const { action, windowId, shape, plane, view, name } = command;
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256) invalid();
  const fields = ['action'];
  if (action !== 'status' && action !== 'create' && action !== 'create_product') {
    if (typeof windowId !== 'string' || !windowId.trim() || windowId.length > 128) invalid();
    fields.push('windowId');
  }

  function dimensions(...keys: string[]) {
    for (const key of keys) {
      const n = command[key];
      if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) invalid();
      if ((key === 'angle' || key === 'expectedAngle') && n > 360) invalid();
      fields.push(key);
    }
  }

  function positiveId(...keys: string[]) {
    for (const key of keys) {
      if (!Number.isSafeInteger(command[key]) || Number(command[key]) < 1) invalid();
      fields.push(key);
    }
  }

  function principalPlane(key: string) {
    const value=command[key];
    if (value!=='XY' && value!=='YZ' && value!=='ZX') invalid();
    fields.push(key);
  }

  switch (action) {
    case 'create':
    case 'create_product':
      fields.push('newWindow');
      if ('newWindow' in command && typeof command.newWindow!=='boolean') invalid();
      break;
    case 'status':
    case 'inspect':
    case 'edges':
    case 'fit':
    case 'release':
      break;
    case 'pad':
    case 'pocket':
      fields.push('shape', 'plane', 'x', 'y', 'z');
      if (Object.hasOwn(command, 'plane') && plane !== 'XY' && plane !== 'YZ' && plane !== 'ZX') invalid();
      for (const key of ['x', 'y', 'z']) if (Object.hasOwn(command, key) && !Number.isFinite(command[key])) invalid();
      dimensions('depth');
      if (shape === 'rectangle') dimensions('width', 'height');
      else if (shape === 'circle') dimensions('radius');
      else if (shape === 'slot') {
        dimensions('length','width');
        if (Number(command.length)<=Number(command.width)) invalid();
        if ('orientation' in command && !Number.isFinite(command.orientation)) invalid();
        fields.push('orientation');
      }
      else if (shape === 'profile') {
        fields.push('profile');
        checkProfile(command.profile, false);
      } else invalid();
      break;
    case 'groove':
    case 'shaft':
      fields.push('profile');
      checkProfile(command.profile, true);
      dimensions('angle');
      break;
    case 'hole':
      fields.push('x', 'y', 'z');
      for (const key of ['x', 'y', 'z']) if (!Number.isFinite(command[key])) invalid();
      dimensions('diameter');
      if (Object.hasOwn(command, 'depth')) dimensions('depth');
      break;
    case 'adjust': {
      positiveId('featureId');
      const dimension=['depth','diameter','angle','width','height','radius','distance','count','spacing'].find(key=>Object.hasOwn(command,key));
      if (!dimension) invalid();
      dimensions('expected'+dimension[0]!.toUpperCase()+dimension.slice(1),dimension);
      if (dimension==='count' && [command.count,command.expectedCount].some(n=>!Number.isSafeInteger(n) || Number(n)<2 || Number(n)>128)) invalid();
      break;
    }
    case 'mirror':
      principalPlane('plane');
      break;
    case 'rect_pattern':
    case 'circular_pattern':
      positiveId('featureId','count');
      if (Number(command.count)<2 || Number(command.count)>128) invalid();
      if (action==='rect_pattern') {
        if (command.axis!=='X' && command.axis!=='Y') invalid();
        fields.push('axis');
        dimensions('spacing');
        if ('secondCount' in command || 'secondSpacing' in command) {
          positiveId('secondCount');
          dimensions('secondSpacing');
          if (Number(command.secondCount)<2 || Number(command.secondCount)*Number(command.count)>256) invalid();
        }
      } else {
        dimensions('angle');
        if (Number(command.angle)*(Number(command.count)-1)>=360) invalid();
      }
      break;
    case 'create_parameter':
      if (typeof name!=='string' || !/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name) || (command.unit!=='mm' && command.unit!=='deg')) invalid();
      fields.push('name','unit');
      dimensions('value');
      if (command.unit==='deg' && Number(command.value)>360) invalid();
      break;
    case 'set_parameter':
      positiveId('parameterId');
      dimensions('expectedValue','value');
      break;
    case 'bind_parameter':
      positiveId('parameterId','featureId');
      if (command.dimension!=='depth' && command.dimension!=='diameter' && command.dimension!=='angle') invalid();
      fields.push('dimension');
      dimensions('expectedValue');
      break;
    case 'constrain':
    case 'remove_constraint': {
      positiveId(action==='constrain'?'componentId':'constraintId');
      const kind=command.constraintType;
      fields.push('constraintType');
      if (kind==='fix') break;
      if (kind!=='offset' && kind!=='coincidence' && kind!=='parallel' && kind!=='perpendicular' && kind!=='angle') invalid();
      if (action==='remove_constraint') {
        if (kind==='offset') dimensions('expectedDistance');
        if (kind==='angle') dimensions('expectedAngle');
        break;
      }
      positiveId('otherComponentId');
      if (command.componentId===command.otherComponentId) invalid();
      principalPlane('plane');
      principalPlane('otherPlane');
      if (kind==='offset') dimensions('distance');
      if (kind==='angle') {
        dimensions('angle');
        if (Number(command.angle)>=180) invalid();
      }
      break;
    }
    case 'edit_constraint':
      positiveId('constraintId');
      if ('distance' in command) dimensions('expectedDistance','distance');
      else {
        dimensions('expectedAngle','angle');
        if (Number(command.angle)>=180 || Number(command.expectedAngle)>=180) invalid();
      }
      break;
    case 'fillet':
    case 'chamfer': {
      const {edgeSet,edgeIds}=command;
      if (typeof edgeSet!=='string' || !edgeSet || edgeSet.length>128 ||
          !Array.isArray(edgeIds) || !edgeIds.length || edgeIds.length>128 || new Set(edgeIds).size!==edgeIds.length ||
          !edgeIds.every(id=>Number.isSafeInteger(id) && id>0)) invalid();
      fields.push('edgeSet','edgeIds');
      dimensions(action==='fillet'?'radius':'distance');
      break;
    }
    case 'surface_revolve':
      spline(command.points);
      if (command.axis!=='X' && command.axis!=='Y' && command.axis!=='Z') invalid();
      fields.push('points','axis');
      dimensions('angle');
      break;
    case 'surface_offset':
      positiveId('surfaceId');
      if (!Number.isFinite(command.distance) || command.distance===0) invalid();
      fields.push('distance');
      break;
    case 'surface_split':
      positiveId('surfaceId');
      principalPlane('plane');
      if (!Number.isFinite(command.offset) || (command.side!==1 && command.side!==-1)) invalid();
      fields.push('offset','side');
      break;
    case 'surface_join':
      positiveId('surfaceId','otherSurfaceId');
      if (command.surfaceId===command.otherSurfaceId) invalid();
      break;
    case 'surface_fill':
      spline(command.points);
      if ((command.points as unknown[]).length<3) invalid();
      fields.push('points');
      break;
    case 'surface_extrude':
      spline(command.points);
      if (!vector(command.direction) || Math.abs(Math.hypot(...command.direction)-1)>1e-6) invalid();
      fields.push('points','direction');
      dimensions('depth');
      break;
    case 'surface_loft':
      if (!Array.isArray(command.sections) || command.sections.length<2 || command.sections.length>16) invalid();
      command.sections.forEach(spline);
      fields.push('sections');
      break;
    case 'surface_move':
      positiveId('surfaceId','sectionIndex','pointIndex');
      if (!vector(command.expectedPoint) || !vector(command.point)) invalid();
      fields.push('expectedPoint','point');
      break;
    case 'insert_component':
    case 'move_component':
      if (!vector(command.position) || !vector(command.rotation)) invalid();
      fields.push('position','rotation');
      if (action==='insert_component') {
        if (typeof command.partPath!=='string' || !/^exports\/CATPart\/interactive-[\w-]+\/[\p{L}\p{N} _-]+\.CATPart$/u.test(command.partPath)) invalid();
        fields.push('partPath');
      } else {
        if (!Number.isSafeInteger(command.componentId) || Number(command.componentId)<=0 || !vector(command.expectedPose,12)) invalid();
        fields.push('componentId','expectedPose');
      }
      break;
    case 'view':
      fields.push('view');
      if (typeof view !== 'string' || !['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric'].includes(view)) invalid();
      break;
    case 'save':
      fields.push('name');
      if (typeof name !== 'string' || name.trim() !== name || !/^[\p{L}\p{N} _-]{1,60}$/u.test(name)
        || /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])$/i.test(name)) invalid();
      break;
    default:
      invalid();
  }
  if (Object.keys(command).some(key => !fields.includes(key))) invalid();
  return { sessionId, command };
}

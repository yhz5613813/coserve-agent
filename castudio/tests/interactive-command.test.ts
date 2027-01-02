import assert from 'node:assert/strict';
import test from 'node:test';
import { interactiveCommand } from '../server/interactive-command.js';
import { HttpError } from '../server/storage.js';

const sessionId = 'session';
const windowId = 'window';
const profile = [[0, 0], [4, 0, 5, 2], [4, 4], [0, 4]];
const pad = { action: 'pad', windowId, shape: 'profile', depth: 2, profile };
const shaft = { action: 'shaft', windowId, profile, angle: 360 };
const hole = { action: 'hole', windowId, x: -3, y: 0, z: 2, diameter: 1 };
const adjust = { action: 'adjust', windowId, featureId: 1 };

function accepted(command: object) {
  const input = { sessionId, ...command };
  const original = structuredClone(input);
  assert.deepEqual(interactiveCommand(input), { sessionId, command });
  assert.deepEqual(input, original);
}

function rejected(value: unknown) {
  assert.throws(() => interactiveCommand(value), error => error instanceof HttpError && error.status === 400);
}

test('keeps session identity separate and limits each command to its own fields', () => {
  for (const action of ['status', 'create']) {
    accepted({ action });
    rejected({ sessionId, action, windowId });
  }
  for (const action of ['inspect', 'fit', 'release']) accepted({ action, windowId });
  for (const value of [null, [], 1, {}, { sessionId, action: 'macro', windowId }, { sessionId, action: 'fit', x: 2, windowId }]) rejected(value);
  for (const id of ['', ' ', 3, 'a'.repeat(257)]) rejected({ sessionId: id, action: 'status' });
  for (const command of [pad, shaft, hole, { ...adjust, expectedAngle: 20, angle: 90 },
    { action: 'view', view: 'top' }, { action: 'save', name: 'Part' }, { action: 'inspect' }]) {
    for (const id of [undefined, '', ' ', 5, 'a'.repeat(129)]) rejected({ sessionId, ...command, windowId: id });
  }
});

test('pads and pockets accept all three sketch shapes and optional global origins', () => {
  accepted(pad);
  for (const action of ['pad', 'pocket']) {
    for (const plane of ['XY', 'YZ', 'ZX']) {
      const base = { action, windowId, plane, depth: 0.2, x: -5, y: 0, z: 4 };
      accepted({ ...base, shape: 'circle', radius: 3 });
      accepted({ ...base, shape: 'rectangle', width: 2, height: 3 });
      accepted({ ...base, shape: 'profile', profile });
    }
  }
  for (const extra of [{ plane: 'XZ' }, { plane: null }, { shape: 'polygon' }, { depth: 0 }, { depth: '2' },
    { x: Infinity }, { radius: 2 }, { shape: 'circle', radius: 2 }, { shape: 'rectangle', width: 1, height: 1 }])
    rejected({ sessionId, ...pad, ...extra });
  rejected({ sessionId, windowId, action: 'pad', shape: 'rectangle', depth: 1, width: 1 });
  rejected({ sessionId, windowId, action: 'pocket', shape: 'circle', depth: 1, radius: -2 });
});

test('checks every profile edge including the closing arc without appending a vertex', () => {
  accepted({ ...pad, profile: [[0, 0], [4, 0], [4, 4, -1, 2]] });
  const ring = Array.from({ length: 128 }, (_, i) => [Math.cos(i / 128 * 2 * Math.PI), Math.sin(i / 128 * 2 * Math.PI)]);
  accepted({ ...pad, profile: ring });
  for (const bad of [null, '[]', [0, 1, 2], [[0, 0], [1, 0]], [...ring, [2, 3]], [...profile, profile[0]],
    [[0, 0], [0, 0], [4, 4]], [[0, 0, 2, 0], [4, 0], [4, 4]], [[0, 0], [4, 0], [4, 4, 2, 2]],
    ...[[], [1], [1, 2, 3], [1, 2, 3, 4, 5], [0, NaN], [4, 3, 2, Infinity], ['0', 1], null].map(row => [...profile, row])]) {
    for (const command of [pad, shaft]) rejected({ sessionId, ...command, profile: bad });
  }
});

test('shaft allows negative axial positions but requires nonnegative radii and a bounded sweep', () => {
  accepted(shaft);
  accepted({ ...shaft, profile: [[-2, 0], [3, 0], [3, 4, 1, 5]], angle: 0.5 });
  for (const extra of [{ angle: undefined }, { angle: 0 }, { angle: 361 }, { angle: NaN },
    { x: 0 }, { y: 0 }, { z: 0 }, { shape: 'profile' }, { plane: 'XY' }, { depth: 2 },
    { profile: [[0, -1], [2, 0], [1, 2]] }, { profile: [[0, 0, 1, -1], [2, 0], [1, 2]] }])
    rejected({ sessionId, ...shaft, ...extra });
});

test('authorizes only exact product references, placements and known edge selections',()=>{
  accepted({action:'create_product',newWindow:true});
  rejected({sessionId,action:'create',newWindow:1});
  const placement={action:'insert_component',windowId,partPath:'exports/CATPart/interactive-K5U1Ut/轮毂 A.CATPart',position:[0,1,2],rotation:[0,0,90]};
  accepted(placement);
  const move={action:'move_component',componentId:2,windowId,position:placement.position,rotation:placement.rotation,expectedPose:[1,0,0,0,1,0,0,0,1,10,0,0]};
  accepted(move);
  const edge={action:'fillet',windowId,edgeSet:'set',edgeIds:[1,3],radius:1};
  accepted(edge);
  accepted({action:'chamfer',windowId,edgeSet:'set',edgeIds:[2],distance:2});
  for (const value of [{...placement,sourceFile:'C:/user.CATPart'},{...placement,partPath:'exports/CATPart/interactive-a/../user.CATPart'},
    {...move,expectedPose:[0]},{...move,componentId:0},{...edge,edgeIds:[1,1]},{...edge,edgeSet:''},{...edge,edgeIds:[]}])
    rejected({sessionId,...value});
});

test('requires usable slot, surface and station definitions',()=>{
  const points=[[0,0,0],[10,3,0],[20,0,0]];
  const extrude={action:'surface_extrude',windowId,points,direction:[0,0,1],depth:10};
  const loft={action:'surface_loft',windowId,sections:[points,points.map(([x,y])=>[x,y,20])]};
  const move={action:'surface_move',windowId,surfaceId:1,sectionIndex:1,pointIndex:2,expectedPoint:points[1],point:[10,4,0]};
  const slot={action:'pocket',windowId,shape:'slot',length:20,width:5,orientation:30,depth:8};
  for (const value of [extrude,loft,move,slot,{...shaft,action:'groove'}]) accepted(value);
  for (const value of [{...extrude,direction:[0,0,0]},{...extrude,points:[...points,points[0]]},{...loft,sections:[points]},
    {...move,sectionIndex:0},{...move,point:[0,1]},{...slot,length:5},{...slot,orientation:'40'}])
    rejected({sessionId,...value});
});

test('shaft accepts a tangent arc but rejects a sweep below the axis between supplied points', () => {
  accepted({ ...shaft, profile: [[0, 1, 2, 0], [4, 1], [2, 4]] });
  accepted({ ...shaft, profile: [[0, 1, 2, 3], [4, 1], [2, 4]] });
  for (const rows of [[[0, 1, 1, 0], [4, 1], [2, 4]], [[4, 1, 1, 0], [0, 1], [2, 4]]]) {
    accepted({ ...pad, profile: rows });
    rejected({ sessionId, ...shaft, profile: rows });
  }
});

test('hole requires all center coordinates and preserves omitted through-all depth', () => {
  accepted(hole);
  accepted({ ...hole, depth: 3 });
  for (const extra of [{ x: undefined }, { y: null }, { z: NaN }, { diameter: 0 }, { diameter: Infinity },
    { depth: null }, { depth: -1 }, { plane: 'XY' }, { radius: 1 }]) rejected({ sessionId, ...hole, ...extra });
});

test('native parameters, patterns and mirrors accept only bounded data and one dimension', () => {
  const featureId=2;
  const create={action:'create_parameter',windowId,name:'Offset_1',unit:'mm',value:2};
  const bind={action:'bind_parameter',windowId,parameterId:1,featureId,dimension:'depth',expectedValue:10};
  const set={action:'set_parameter',windowId,parameterId:1,expectedValue:2,value:3};
  const rect={action:'rect_pattern',windowId,featureId,count:3,spacing:12,axis:'X'};
  const radial={action:'circular_pattern',windowId,featureId,count:6,angle:60};
  for (const item of [create,bind,set,rect,radial,{...rect,secondCount:2,secondSpacing:4},{action:'mirror',windowId,plane:'YZ'}]) accepted(item);
  for (const item of [{...create,name:'x+1'},{...create,unit:'kg'},{...create,name:'a/b'},{...bind,expression:'Height'},
    {...bind,dimension:'unknown'},{...set,expectedValue:0},{...set,parameterId:0},{...rect,count:1},{...rect,axis:'Z'},
    {...rect,secondCount:2},{...rect,secondCount:100,secondSpacing:1},{...radial,count:7},{...radial,count:3.5}])
    rejected({sessionId,...item});
  for (const key of ['Width','Height','Radius','Distance','Count','Spacing']) {
    const pair={['expected'+key]:2,[key[0]!.toLowerCase()+key.slice(1)]:3};
    accepted({...adjust,...pair});
    rejected({sessionId,...adjust,...pair,expectedDepth:1,depth:3});
  }
});

test('assembly constraints require the exact pair of occurrence planes or a single fixed occurrence',()=>{
  const fix={action:'constrain',windowId,componentId:1,constraintType:'fix'};
  const planes={...fix,otherComponentId:2,plane:'ZX',otherPlane:'YZ',constraintType:'parallel'};
  const edit={action:'edit_constraint',constraintId:1,windowId,expectedDistance:10,distance:12};
  const remove={action:'remove_constraint',constraintId:2,windowId,constraintType:'angle',expectedAngle:30};
  accepted(remove);
  accepted({action:'remove_constraint',windowId,constraintId:1,constraintType:'fix'});
  rejected({sessionId,...remove,constraintType:'offset'});
  rejected({sessionId,...remove,expectedAngle:undefined});
  for (const item of [fix,planes,{...planes,constraintType:'coincidence'},{...planes,constraintType:'perpendicular'},
    {...planes,constraintType:'angle',angle:45},{...planes,constraintType:'offset',distance:3},edit]) accepted(item);
  for (const item of [{...fix,plane:'XY'},{...planes,otherComponentId:1},{...planes,otherPlane:'Face.1'},
    {...planes,constraintType:'distance'},{...planes,constraintType:'angle',angle:180},{...edit,expectedDistance:undefined},
    {...edit,expectedAngle:30,angle:55},{...edit,constraintId:0}]) rejected({sessionId,...item});
});

test('derived surfaces reference only tracked surfaces, planes, axes and numeric points',()=>{
  const points=[[10,0,0],[12,0,10],[10,0,20]];
  const spin={action:'surface_revolve',points,axis:'Z',angle:180,windowId};
  const split={action:'surface_split',surfaceId:1,plane:'XY',side:-1,offset:0,windowId};
  const offset={action:'surface_offset',surfaceId:1,distance:-1.5,windowId};
  const join={action:'surface_join',surfaceId:2,otherSurfaceId:3,windowId};
  const fill={action:'surface_fill',points,windowId};
  for (const item of [spin,split,offset,join,fill]) accepted(item);
  for (const item of [{...spin,angle:380},{...spin,axis:'diag'},{...offset,distance:0},{...split,side:0},{...split,offset:Infinity},
    {...join,otherSurfaceId:2},{...join,surfaceId:-1},{...fill,points:points.slice(0,2)},{...fill,points:[...points,points[0]]}]) rejected({sessionId,...item});
});

test('adjust accepts one matching positive pair and a positive safe integer feature ID', () => {
  const depth = { expectedDepth: 2, depth: 1 };
  const diameter = { expectedDiameter: 3, diameter: 2 };
  const angle = { expectedAngle: 360, angle: 45 };
  for (const pair of [depth, diameter, angle]) accepted({ ...adjust, ...pair });
  for (const extra of [{}, { depth: 2 }, { expectedDepth: 1 }, { expectedDepth: 1, diameter: 2 },
    { ...depth, ...diameter }, { ...angle, ...depth }, { ...diameter, angle: 90 }, { ...angle, expectedAngle: 361 },
    { ...angle, angle: 0 }, { ...angle, angle: 361 }, { ...diameter, expectedDiameter: -1 }, { ...depth, depth: NaN }])
    rejected({ sessionId, ...adjust, ...extra });
  for (const featureId of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) rejected({ sessionId, ...adjust, ...depth, featureId });
});

test('view accepts only the named orientations', () => {
  for (const view of ['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric']) accepted({ action: 'view', windowId, view });
  for (const view of ['iso', 'Front', undefined]) rejected({ sessionId, action: 'view', windowId, view });
});

test('save accepts a Unicode stem and never accepts a path, extension or device name', () => {
  const save = { action: 'save', windowId };
  for (const name of ['轴承 １２_A-2', 'Étage 7', '𠀀'.repeat(60), 'COM10']) accepted({ ...save, name });
  for (const name of ['', undefined, 'a'.repeat(61), ' x', 'x ', 'x\n', 'x.y', 'file.CATPart', '../x', 'a\\b', 'C:x',
    'con', 'PRN', 'AuX', 'nul', 'com1', 'LPT9', 'COM¹', 'lpt²', 'COM³']) rejected({ sessionId, ...save, name });
  rejected({ sessionId, ...save, name: 'Part', path: 'other.CATPart' });
});

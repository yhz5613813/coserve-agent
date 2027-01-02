import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateDuration, recordDuration, timingGroup } from '../src/components/catpart-timing.js';

test('CATPart timing separates routes, methods, size classes and writer options',()=>{
  const group = timingGroup(1024,'history');
  assert.ok(group);
  assert.equal(group,timingGroup(2047,'history'));
  assert.notEqual(group,timingGroup(2048,'history'));
  assert.notEqual(group,timingGroup(1024,'stock-prism'));
  assert.equal(timingGroup(1024,'hybrid'),'local:hybrid:10');
  assert.notEqual(timingGroup(1024,'hybrid'),timingGroup(1024,'multi-copy'));
  assert.equal(timingGroup(1024,'private.step'),undefined);
  assert.equal(timingGroup(0,'history'),undefined);
  const builtin = timingGroup(1024,'solid',{bundled:true});
  assert.ok(builtin);
  assert.notEqual(group,builtin);
  assert.notEqual(builtin,timingGroup(1024,'surface',{bundled:true}));
  assert.notEqual(timingGroup(1024,'surface',{}),timingGroup(1024,'surface',{multiple:true}));
  assert.notEqual(builtin,timingGroup(1024,'solid',{bundled:true,skeleton:true}));
  assert.notEqual(builtin,timingGroup(1024,'solid',{}));
});

test('CATPart timing ignores stale or invalid data and bounds history',t=>{
  const group = timingGroup(1024,'history')!;
  let raw = 'broken';
  const previous = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem:()=>raw, setItem:(_key:string,value:string)=>{ raw=value; },
  }});
  t.after(()=>{
    if (previous) Object.defineProperty(globalThis,'localStorage',previous);
    else Reflect.deleteProperty(globalThis,'localStorage');
  });
  assert.equal(estimateDuration(group),undefined);
  raw = JSON.stringify(Array(3).fill({group,ms:5000,at:Date.now()-31*86400000}));
  for (const ms of [0,-1,Infinity,NaN,3600001,4900,5100]) recordDuration(group,ms);
  assert.equal(estimateDuration(group),undefined);
  recordDuration(group,5000);
  assert.equal(estimateDuration(group),5000);
  recordDuration(group,60000);
  assert.equal(estimateDuration(group),undefined);
  for (let i=0;i<100;i++) recordDuration(group,8000);
  assert.equal(estimateDuration(group),8000);
  assert.equal(JSON.parse(raw).length,96);
  assert.deepEqual(Object.keys(JSON.parse(raw)[0]),['group','ms','at']);
});

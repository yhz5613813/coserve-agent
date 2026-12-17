import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { Store } from '../server/storage.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { exportRoutes } from '../server/exports.js';

test('FreeCAD exports survive edits to one hole, pad and loft section', {skip:!process.env.TEST_FREECAD_CMD}, async t => {
  const cwd = await fs.mkdtemp(path.resolve('native-test-'));
  const fixture = () => execFileSync(process.env.TEST_FREECAD_CMD!,[path.resolve('tests/native-tree.py')],{cwd,stdio:['ignore','inherit','inherit'],windowsHide:true,timeout:60000});
  fixture();
  const store = new Store(path.join(cwd,'data'));
  await store.init();
  const project = await store.createProject('工作树');
  const app = express();
  app.use(express.json());
  exportRoutes(app,store,new History(store),async (_id,fn)=>fn(),new Events());
  app.use((e:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(e.status || 500).send(e.message));
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{server.close();});
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const addr=server.address();
  assert.ok(addr && typeof addr!=='string');
  const url='http://127.0.0.1:'+addr.port+'/api/projects/'+project.id+'/native-export';
  const root=store.workspace(project.id);
  for (const name of ['plate','loft','solid','sphere']) {
    const source=name+'.step';
    await fs.copyFile(path.join(cwd,source),path.join(root,source));
    const status=await (await fetch(url+'?path='+source)).json();
    assert.deepEqual(status,{freecad:true,catia:false});
    const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:source,format:'FCStd'})});
    const result=await response.text();
    assert.equal(response.status,name==='sphere'?422:201,name+' '+result);
    if(response.ok) await fs.copyFile(path.join(root,JSON.parse(result).path),path.join(cwd,name+'.FCStd'));
  }
  fixture();
  console.log(cwd,await fs.readFile(path.join(cwd,'verified.txt'),'utf8'));
  if (!process.env.KEEP_NATIVE_FIXTURES) await fs.rm(cwd,{recursive:true,force:true});
});

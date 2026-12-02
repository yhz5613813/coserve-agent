import {useEffect,useMemo,useRef,useState} from 'react';
import {LoaderCircle} from 'lucide-react';
import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {Numeric} from './Numeric';

/** Surface of a solid in metres: triangles index `points`, and `surface_ids[i]` is the CAD face of triangle i. */
type Surface={points:number[][];triangles:number[][];surface_ids:number[];displacements?:number[][];fields?:Record<string,number[]>};
export type SolidGeometry={sourceHash:string;components:{id:number;name:string}[];named_selections:Record<string,number[]>;surfaces:{id:number;name:string;area_m2:number}[];display:Surface};
/** One support or load row as edited, in mm/N/MPa; `faces` are CAD face ids. */
export type SolidRow={key:number;role:'support'|'force'|'pressure';name:string;faces:number[];vector:[number,number,number];pressure:number};

const roleColor={support:'#2f6fd6',force:'#d64532',pressure:'#d68a1e'};

export function solidFieldScale(values:number[],field:string){
 const maximum=values.reduce((peak,v)=>Math.max(peak,Math.abs(v)),0);
 const label=field==='stress'?(maximum/1e6).toFixed(2)+' MPa':(maximum*1000).toFixed(3)+' mm';
 return {values,maximum,label};
}

/**
 * Three.js view of a solid surface. With `paint` it colours faces and reports clicked CAD faces through `onPick`;
 * with `scale` it colours each vertex by the selected nodal field (0 to its displayed maximum) and offsets vertices by `factor` × displacement.
 */
function SolidView({surface,paint,onPick,scale,factor=0,active}:{surface:Surface;paint?:(face:number)=>string|undefined;onPick?:(face:number)=>void;scale?:ReturnType<typeof solidFieldScale>;factor?:number;active:boolean}){
 const host=useRef<HTMLDivElement>(null),live=useRef(active),pick=useRef(onPick),colour=useRef(paint);live.current=active;pick.current=onPick;colour.current=paint;
 const repaint=useRef<()=>void>(()=>{});
 useEffect(()=>{const el=host.current!;let frame=0,disposed=false;
  const scene=new THREE.Scene();scene.background=new THREE.Color(getComputedStyle(el).getPropertyValue('--embed-surface').trim()||'#f2f4ee');
  const renderer=new THREE.WebGLRenderer({antialias:true});renderer.setPixelRatio(Math.min(devicePixelRatio,2));el.appendChild(renderer.domElement);
  const values=scale?.values,top=scale?.maximum||1,u=surface.displacements;
  const positions:number[]=[],colors:number[]=[];
  for(const tri of surface.triangles)for(const n of tri)positions.push(...surface.points[n].map((v,a)=>v+(u&&factor?factor*u[n][a]:0)));
  const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  const c=new THREE.Color(),base=new THREE.Color('#b9bdb4');
  const fill=()=>{colors.length=0;surface.triangles.forEach((tri,i)=>{const face=surface.surface_ids[i],painted=colour.current?.(face);
   for(const n of tri){if(values)c.setHSL((1-Math.min(1,Math.abs(values[n])/top))*2/3,1,.52,THREE.SRGBColorSpace);else c.copy(painted?new THREE.Color(painted):base);colors.push(c.r,c.g,c.b);}});
   geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));};
  fill();repaint.current=fill;geometry.computeVertexNormals();geometry.computeBoundingSphere();
  const mesh=new THREE.Mesh(geometry,values?new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide}):new THREE.MeshLambertMaterial({vertexColors:true,side:THREE.DoubleSide}));scene.add(mesh);
  scene.add(new THREE.AmbientLight(0xffffff,1.6));const light=new THREE.DirectionalLight(0xffffff,1.4);light.position.set(1,-1.4,2);scene.add(light);
  const edges=new THREE.LineSegments(new THREE.EdgesGeometry(geometry,30),new THREE.LineBasicMaterial({color:'#5c6157'}));scene.add(edges);
  const sphere=geometry.boundingSphere!,camera=new THREE.PerspectiveCamera(35,1,sphere.radius/100,sphere.radius*100);camera.up.set(0,0,1);
  camera.position.copy(sphere.center).add(new THREE.Vector3(1.2,-1.6,1.1).normalize().multiplyScalar(sphere.radius*3.2));
  const controls=new OrbitControls(camera,renderer.domElement);controls.target.copy(sphere.center);controls.update();
  const ray=new THREE.Raycaster(),pointer=new THREE.Vector2();let down:[number,number]|undefined;
  renderer.domElement.addEventListener('pointerdown',e=>{down=[e.clientX,e.clientY];});
  renderer.domElement.addEventListener('pointerup',e=>{if(!pick.current||!down||Math.hypot(e.clientX-down[0],e.clientY-down[1])>4)return;
   const r=renderer.domElement.getBoundingClientRect();pointer.set((e.clientX-r.left)/r.width*2-1,-(e.clientY-r.top)/r.height*2+1);ray.setFromCamera(pointer,camera);
   const hit=ray.intersectObject(mesh,false)[0];if(hit?.faceIndex!=null)pick.current(surface.surface_ids[hit.faceIndex]);});
  const resize=()=>{const w=el.clientWidth,h=el.clientHeight;renderer.setSize(w,h);camera.aspect=w/h;camera.updateProjectionMatrix();};const ro=new ResizeObserver(resize);ro.observe(el);resize();
  const draw=()=>{if(disposed)return;if(live.current){controls.update();renderer.render(scene,camera);}frame=requestAnimationFrame(draw);};draw();
  return()=>{disposed=true;cancelAnimationFrame(frame);ro.disconnect();controls.dispose();geometry.dispose();(mesh.material as THREE.Material).dispose();edges.geometry.dispose();(edges.material as THREE.Material).dispose();renderer.dispose();el.replaceChildren();};
 },[surface,scale,factor]);
 useEffect(()=>{repaint.current();},[paint]);
 return <div ref={host} className="field-view"/>;
}

let nextKey=1;
const row=(role:SolidRow['role'],name:string):SolidRow=>({key:nextKey++,role,name,faces:[],vector:[0,0,-1000],pressure:1});
/** A new case starts with one fixed support and one force, both without faces. */
export const initialSolidRows=()=>[row('support','固定约束'),row('force','集中力')];

/**
 * Step 2 of a general solid analysis: inspects the STEP, lets the user pick faces in 3D for each support and load,
 * and builds the strength LoadCase (SI units) passed to `onRun`.
 */
export function SolidCaseEditor({base,source,material,disabled,rows,setRows,onRun}:{base:string;source:string;material:{young_modulus_Pa:number;poisson_ratio:number;density_kg_m3:number;yield_strength_Pa?:number};disabled:boolean;rows:SolidRow[];setRows:(update:(rows:SolidRow[])=>SolidRow[])=>void;onRun:(loadCase:unknown)=>void}){
 const [geometry,setGeometry]=useState<SolidGeometry>(),[error,setError]=useState(''),[active,setActive]=useState(0),[mesh,setMesh]=useState<number>();
 useEffect(()=>{let live=true;setGeometry(undefined);setError('');
  fetch(base+'/structural/inspect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source})}).then(async r=>{const j=await r.json();if(!r.ok)throw Error(j.error||r.statusText);if(live)setGeometry(j);}).catch(e=>{if(live)setError((e as Error).message);});
  return()=>{live=false;};},[base,source]);
 const current=rows[active];
 const update=(i:number,patch:Partial<SolidRow>)=>setRows(v=>v.map((r,k)=>k===i?{...r,...patch}:r));
 const toggle=(face:number)=>{if(!current)return;update(active,{faces:current.faces.includes(face)?current.faces.filter(f=>f!==face):[...current.faces,face]});};
 const owner=new Map<number,SolidRow>();rows.forEach(r=>r.faces.forEach(f=>owner.set(f,r)));
 const paint=(face:number)=>{const r=owner.get(face);return r&&(r===current?'#f2b632':roleColor[r.role]);};
 const supports=rows.filter(r=>r.role==='support'),loads=rows.filter(r=>r.role!=='support');
 const multi=(geometry?.components.length??0)>1;
 const problem=!geometry?'':!supports.some(r=>r.faces.length)?'至少为一个约束选择固定面':rows.find(r=>!r.faces.length)?`「${rows.find(r=>!r.faces.length)!.name}」还没有选面`:!loads.length?'至少添加一个载荷':'';
 const run=()=>{const selection=(r:SolidRow)=>({kind:'faces',face_ids:r.faces});
  const globalMaterial={name:'用户材料',...material};
  const loadCase={name:'结构静力分析',material:globalMaterial,assembly_mode:multi?'independent':'unconfigured',
   ...(multi&&{component_materials:Object.fromEntries(geometry!.components.map(c=>[c.id,globalMaterial]))}),
   supports:supports.map(r=>({name:r.name,selection:selection(r)})),
   loads:loads.map(r=>r.role==='force'?{name:r.name,kind:'force',selection:selection(r),vector:r.vector}:{name:r.name,kind:'pressure',selection:selection(r),pressure_Pa:r.pressure*1e6}),
   mesh:mesh?{size_m:mesh/1000}:{}};
  onRun(loadCase);};
 if(error)return <p role="alert" className="form-error">{error}</p>;
 if(!geometry)return <div className="ui-actions" role="status"><LoaderCircle className="spin" size={14}/><span className="ui-hint">正在识别模型表面…</span></div>;
 return <div className="ui-stack">
  <p className="ui-hint">选中一行后，在视图中点击模型表面即可加入或移出该行的作用面（橙色为当前行，蓝色为约束，红色为载荷）。</p>
  <SolidView surface={geometry.display} paint={paint} onPick={toggle} active/>
  {rows.map((r,i)=><div key={r.key} className="ui-grid" onClick={()=>setActive(i)} style={{outline:i===active?'2px solid #f2b632':undefined,borderRadius:6,padding:4}}>
   <label className="ui-field">类型<select value={r.role} onChange={e=>update(i,{role:e.target.value as SolidRow['role']})}><option value="support">固定约束</option><option value="force">集中力</option><option value="pressure">压力</option></select></label>
   <label className="ui-field">名称<input value={r.name} onChange={e=>update(i,{name:e.target.value})}/></label>
   <label className="ui-field">快速选面<select value="" onChange={e=>{if(e.target.value)update(i,{faces:geometry.named_selections[e.target.value]});}}><option value="">已选 {r.faces.length} 个面</option>{Object.keys(geometry.named_selections).filter(k=>k!=='全部表面').map(k=><option key={k} value={k}>{k}</option>)}</select></label>
   {r.role==='force'&&(['x','y','z'] as const).map((a,k)=><Numeric key={a} required label={`F${a}（N）`} value={r.vector[k]} onCommit={v=>{if(v!==undefined){const vector=[...r.vector] as SolidRow['vector'];vector[k]=v;update(i,{vector});}}}/>)}
   {r.role==='pressure'&&<Numeric required label="压力（MPa，正值压向表面）" step={.01} value={r.pressure} onCommit={v=>{if(v!==undefined)update(i,{pressure:v});}}/>}
   <div className="ui-actions"><button className="text-button" onClick={e=>{e.stopPropagation();update(i,{faces:[]});}}>清空选面</button>{rows.length>1&&<button className="text-button" onClick={e=>{e.stopPropagation();setRows(v=>v.filter((_,k)=>k!==i));setActive(0);}}>删除</button>}</div>
  </div>)}
  <div className="ui-actions"><button className="button" onClick={()=>{setRows(v=>[...v,row('support','固定约束')]);setActive(rows.length);}}>添加约束</button><button className="button" onClick={()=>{setRows(v=>[...v,row('force','集中力')]);setActive(rows.length);}}>添加载荷</button></div>
  {multi&&<p className="ui-hint warn">模型含 {geometry.components.length} 个实体，将按“各实体独立计算、互不传力”处理，每个实体都需要自己的约束。</p>}
  <details className="ui-disclosure"><summary>高级</summary><Numeric label="网格尺寸（mm，留空自动）" min={0.1} value={mesh} onCommit={setMesh}/></details>
  <div className="ui-actions"><button className="button primary" disabled={disabled||!!problem} onClick={run}>运行分析</button>{problem&&<span className="ui-hint">{problem}</span>}</div>
 </div>;
}

/** Result of a succeeded `solid_static` run: peak values, a nodal field view and the PDF report. */
export function SolidResult({run,file,active}:{run:any;file:(p:string,download?:boolean)=>string;active:boolean}){
 const s=run.summary,[display,setDisplay]=useState<Surface>(),[field,setField]=useState('stress'),[factor,setFactor]=useState(0);
 const [error,setError]=useState(''),displayUrl=file('static/display.json');
 useEffect(()=>{
  let live=true;
  setDisplay(undefined);setError('');
  fetch(displayUrl).then(r=>{
   if(!r.ok)throw new Error('HTTP '+r.status);
   return r.json();
  }).then(d=>{if(live)setDisplay(d);}).catch(e=>{if(live)setError('无法加载结果云图：'+e.message);});
  return()=>{live=false;};
 },[displayUrl]);
 const safety=s.minimum_safety_factor;
 const scale=useMemo(()=>{const values=display?.fields?.[field];return values&&solidFieldScale(values,field);},[display,field]);
 return <>
  <div className="ui-metrics"><div><span>积分点峰值 Mises 应力</span><strong>{(s.maximum_von_mises_Pa/1e6).toFixed(2)} <small>MPa</small></strong></div><div><span>最大总位移</span><strong>{(s.maximum_displacement_m*1000).toFixed(3)} <small>mm</small></strong></div>{safety!=null&&<div><span>最小安全系数</span><strong>{safety.toFixed(2)}</strong></div>}</div>
  <p className="ui-hint">线弹性小变形静力分析{run.material&&` · E ${run.material.E_MPa} MPa · ν ${run.material.nu}`}{safety==null?' · 未填写屈服强度，不计算安全系数':''}。</p>
  <div className="ui-actions"><select className="ui-select sm" aria-label="云图变量" value={field} onChange={e=>setField(e.target.value)}><option value="stress">Mises 应力</option><option value="displacement">总位移</option></select><Numeric required label="变形倍率" className="ui-check" inputClassName="ui-input sm" style={{width:56}} min={0} max={1000} step={10} value={factor} onCommit={v=>{if(v!==undefined)setFactor(Math.max(0,v));}}/></div>
  {error&&<p className="form-error" role="alert">{error}</p>}
  {display&&<SolidView surface={display} scale={scale} factor={factor} active={active}/>}
  {scale&&<div className="ui-legend solid-legend"><span>表面节点 · 0</span><i/><span>{scale.label}</span></div>}
  <div className="ui-actions">{s.report_error?<span role="alert" className="form-error">{s.report_error}</span>:<a className="button primary" href={file('static/report.pdf',true)}>下载报告</a>}<a className="button" href={file('static/analysis.inp',true)}>求解输入文件</a></div>
 </>;
}

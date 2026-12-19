"""CAStudio adapter. Upstream runtime/exporter remain unmodified APIs."""
import argparse, hashlib, json
from pathlib import Path


def dump(path, data):
    Path(path).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def volume(shape):
    from OCP.GProp import GProp_GProps
    from OCP.BRepGProp import BRepGProp
    p = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, p)
    return p.Mass()


def read_step(path):
    from OCP.STEPControl import STEPControl_Reader
    from OCP.IFSelect import IFSelect_RetDone
    reader = STEPControl_Reader()
    if reader.ReadFile(str(path)) != IFSelect_RetDone:
        raise ValueError("Cannot read STEP")
    reader.TransferRoots()
    return reader.OneShape()


def graph_history(session):
    """Reduce the engine DAG to numeric operations. Never replay project code at export."""
    leaf, = session.result_node_ids
    nodes, indices = [], {}
    def visit(key):
        if key in indices:
            return indices[key]
        item = session.graph.get_node(key)
        op, a = item.op, item.params
        ctx = item.context or {}
        if any(list(ctx.get(k,v))!=v for k,v in dict(origin=[0,0,0], x_axis=[1,0,0],
                                                y_axis=[0,1,0], z_axis=[0,0,1]).items()):
            raise ValueError('local frame')
        if op in ('make_box_rsolid','make_cylinder_rsolid'):
            box = op == 'make_box_rsolid'
            dims = [a[k] for k in (('width','height','depth') if box else ('radius','height'))]
            node = dict(op='box' if box else 'cylinder',dims=dims,base=a['bottom_face_center'],
                        axis=a.get('axis',[0,0,1]))
        else:
            kind = {'make_cut_rsolid':'cut','make_union_rsolid':'union'}[op]
            node = dict(op=kind,inputs=[visit(i.node_id) for i in item.inputs])
        indices[key] = len(nodes)
        nodes.append(node)
        return indices[key]
    visit(leaf)
    return dict(version=1, nodes=nodes, engine='GraphSession')


def run_with_history(cad, execute, result_key):
    """Trace public operations in this single-use build process only."""
    import functools, inspect, math
    from castudio_runtime.recording.graph import get_active_session
    originals, nodes, refs, sessions = {}, [], {}, {}

    def trace(fn, op):
        signature = inspect.signature(fn)

        @functools.wraps(fn)
        def call(*args, **kwargs):
            result = fn(*args, **kwargs)
            if len(sessions)<512:
                sessions[id(result)] = get_active_session()
            if len(nodes) >= 512:
                return result
            try:
                bound = signature.bind(*args, **kwargs)
                bound.apply_defaults()
                a = bound.arguments
                if op in ('box', 'cylinder'):
                    keys = ('width','height','depth') if op == 'box' else ('radius','height')
                    dims = [float(a[k]) for k in keys]
                    base = list(map(float, a['bottom_face_center']))
                    axis = list(map(float, a.get('axis', (0,0,1))))
                    if not all(map(math.isfinite, dims+base+axis)):
                        return result
                    node = dict(op=op, dims=dims, base=base, axis=axis)
                else:
                    inputs = [refs[id(item)][1] for x in args
                              for item in (x if isinstance(x,(tuple,list)) else [x])]
                    if len(inputs)<2:
                        return result
                    node = dict(op=op, inputs=inputs)
                refs[id(result)] = (result, len(nodes))
                nodes.append(node)
            except (KeyError, TypeError, ValueError, OverflowError):
                pass  # Unsupported inputs invalidate this branch, never the STEP build.
            return result
        return call

    try:
        for name, op in [('make_box_rsolid','box'), ('make_cylinder_rsolid','cylinder'),
                         ('cut_rsolid','cut'), ('union_rsolid','union')]:
            originals[name] = getattr(cad, name)
            setattr(cad, name, trace(originals[name], op))
        run = execute()
        session = sessions.get(id(run.values.get(result_key)))
    finally:
        for name, fn in originals.items():
            setattr(cad, name, fn)
    ref = refs.get(id(run.values.get(result_key)))
    try:
        if session:
            session.clear_results()
            session.capture_result(value=run.values[result_key])
        graph = graph_history(session) if session else None
    except Exception:
        graph = None  # Older engines and operations outside the portable subset.
    if not ref:
        return run, graph
    for name, value in run.values.items():
        if id(value) in refs and name.isidentifier():
            nodes[refs[id(value)][1]]['label'] = name[:48]
    # Discard construction solids that do not contribute to the exported body.
    needed = {ref[1]}
    for i in reversed(range(ref[1]+1)):
        if i in needed:
            needed.update(nodes[i].get('inputs', []))
    indices = {old:new for new,old in enumerate(sorted(needed))}
    tree = [nodes[i] for i in indices]
    for node in tree:
        if 'inputs' in node:
            node['inputs'] = [indices[i] for i in node['inputs']]
    if graph and len(graph['nodes']) == len(tree):
        for original, recorded in zip(tree, graph['nodes']):
            if original.get('label') and original['op']==recorded['op']:
                recorded['label'] = original['label']
        return run, graph
    return run, dict(version=1, nodes=tree)


def build(notebook, output, template, params_from):
    import time
    started=time.monotonic()
    print('CAStudio: loading CAD runtime',flush=True)
    from castudio_runtime.runtime.runner import run_notebook
    from castudio_runtime.runtime.config import read_notebook_config
    from castudio_runtime.runtime.params import read_saved_params, list_parameters
    from castudio_runtime.product.packages import build_product_package, encode_product_package
    out = Path(output); out.mkdir(parents=True, exist_ok=True)
    print('CAStudio: executing notebook (cell cache disabled in stage 1)',flush=True)
    # The editor keeps its saved slider values under the original notebook's path; the frozen copy has a different path.
    saved=read_saved_params(read_notebook_config(Path(params_from)))
    # An overridden cell does not run, so a slider saved for one variable carries the cell's other parameters at their source values.
    specs=list_parameters(notebook); touched={s.cell for s in specs if s.name in saved}
    overrides={**{s.name:s.default for s in specs if s.cell in touched}, **saved}
    dump(out/'effective-parameters.json',overrides)
    import cadflow as cad
    # Face-only notebooks have no Part (the engine requires a solid Part body).
    surface_only = '# cadflow: surface' in Path(notebook).read_text(encoding='utf8').splitlines()
    run, tree = run_with_history(cad, lambda: run_notebook(Path(notebook),overrides=overrides,product=not surface_only),
                                 'tagged' if template == 'cylinder' else 'body')
    run_seconds=time.monotonic()-started
    print('CAStudio: notebook completed '+json.dumps([c.status for c in run.cells]),flush=True)
    if not surface_only:
        print('CAStudio: building scene package',flush=True)
        package=build_product_package(run.product)
        print('CAStudio: encoding scene package',flush=True)
        payload = encode_product_package(package)
        (out/f"{template}.scadpkg").write_bytes(payload)
    v = run.values
    build_solid(template, cad, v, run, out, notebook, overrides, started, run_seconds, tree, surface_only)


def build_solid(template, cad, v, run, out, notebook, overrides, started, run_seconds, tree, surface_only):
    """The notebook solid is published as STEP, STL and a build record, after a validity and single-solid check."""
    import time
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    step = out/f"{template}.step"
    print("CAStudio: writing STEP",flush=True)
    body = v["tagged" if template == "cylinder" else "body"]
    cad.export_step(body, str(step))
    print("CAStudio: writing STL",flush=True)
    cad.export_stl(body, str(out/f"{template}.stl"))
    print(f'CAStudio: checking exported {template}',flush=True)
    shape = read_step(step)
    if not BRepCheck_Analyzer(shape).IsValid():
        raise ValueError("Invalid exported CAD")
    it = TopExp_Explorer(shape, TopAbs_SOLID); solids = 0
    while it.More():
        solids += 1; it.Next()
    from OCP.TopAbs import TopAbs_FACE
    surface = solids == 0 and TopExp_Explorer(shape, TopAbs_FACE).More()
    if surface_only and not surface:
        raise ValueError('Surface notebook requires an open face or shell')
    if not surface_only and solids != 1:
        raise ValueError(f"{template} body must be one connected CAD solid")
    record = dict(schema_version=1, template=template, engine="cadflow 0.2.0",
        source_sha256=hashlib.sha256(step.read_bytes()).hexdigest(),
        notebook_sha256=hashlib.sha256(Path(notebook).read_bytes()).hexdigest(),
        parameters={k: x for k,x in v.items() if k.isupper() and isinstance(x,(int,float,bool))},
        geometry_kind="surface" if surface else "solid", volume_mm3=0 if surface else volume(shape), parameter_overrides=overrides,
        cells=[dict(key=c.key, name=c.name, status=c.status) for c in run.cells],
        timings={"notebook_seconds":run_seconds,"total_seconds":time.monotonic()-started})
    if tree:
        record['native_tree'] = tree
    dump(out/f"{template}.build.json", record)
    print("CASTUDIO_RESULT="+json.dumps(record, ensure_ascii=True), flush=True)


def serve(workspace, port, parent, entry):
    print('CAStudio: loading parametric CAD editor runtime',flush=True)
    # The migrated editor lives inside CAStudio; reject cross-site HTTP/WS writes.
    from castudio_runtime.editor import server
    original = server.create_app
    class LocalOnly:
        def __init__(self, app): self.app = app
        async def __call__(self, scope, receive, send):
            if scope['type'] in ('http', 'websocket'):
                headers = dict(scope.get('headers', []))
                origin = headers.get(b'origin', b'').decode()
                host = headers.get(b'host', b'').decode()
                valid_hosts = {f'127.0.0.1:{port}', f'localhost:{port}'}
                allowed = {f'http://127.0.0.1:{port}', f'http://localhost:{port}', parent}
                if host not in valid_hosts or (origin and origin not in allowed):
                    if scope['type']=='websocket': await send({'type':'websocket.close', 'code':1008})
                    else:
                        await send({'type':'http.response.start','status':403,'headers':[]})
                        await send({'type':'http.response.body','body':b'Local CAStudio requests only'})
                    return
            await self.app(scope,receive,send)
    def create_app(state):
        from starlette.responses import JSONResponse
        from starlette.routing import Route
        from castudio_runtime.runtime.params import read_saved_params
        async def settled(request):
            expected = await request.json()
            if expected.get('notebook') != entry or not state.notebook or state.notebook.name != entry:
                return JSONResponse({'ready': False, 'error': f'请切回 {entry} 后发布'}, status_code=409)
            current = {c['id']: c for c in state.cells}
            checks = [current.get(c['id'], {}).get('code', '').strip() == c['code'].strip() for c in expected.get('cells', [])]
            values = state.snapshot()['parameters']
            checks.extend(values.get(k) == v for k,v in expected.get('parameters', {}).items())
            for item in expected.get('modules', []):
                target = (state.workspace/item['path']).resolve()
                if not target.is_relative_to(state.workspace.resolve()):
                    return JSONResponse({'ready': False, 'error': 'Invalid module'}, status_code=400)
                checks.append(target.read_text(encoding='utf-8') == item['code'])
            busy = state._rebuild_inflight or bool(state._pending_params) or any(c.get('status') in ('running','queued') for c in current.values())
            return JSONResponse({'ready': bool(current) and all(checks) and not busy})
        app = original(state)
        app.router.routes.insert(0, Route('/api/castudio/settled', settled, methods=['POST']))
        return LocalOnly(app)
    server.create_app = create_app
    return server.serve_workspace(Path(workspace), host="127.0.0.1", port=port, open_browser=False,
                                  notebook=Path(workspace)/entry)


if __name__ == '__main__':
    p=argparse.ArgumentParser();sub=p.add_subparsers(dest='op',required=True)
    s=sub.add_parser('serve');s.add_argument('workspace');s.add_argument('port',type=int);s.add_argument('parent');s.add_argument('entry')
    b=sub.add_parser('build');b.add_argument('notebook');b.add_argument('output');b.add_argument('template',choices=['cylinder','plate','blank']);b.add_argument('params_from')
    a=p.parse_args()
    if a.op=='serve': serve(a.workspace,a.port,a.parent,a.entry)
    elif a.op=='build': build(a.notebook,a.output,a.template,a.params_from)

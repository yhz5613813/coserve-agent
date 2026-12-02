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
    run = run_notebook(Path(notebook),overrides=overrides)
    run_seconds=time.monotonic()-started
    print('CAStudio: notebook completed '+json.dumps([c.status for c in run.cells]),flush=True)
    print('CAStudio: building scene package',flush=True)
    package=build_product_package(run.product)
    print('CAStudio: encoding scene package',flush=True)
    payload = encode_product_package(package)
    (out/f"{template}.scadpkg").write_bytes(payload)
    import cadflow as cad
    v = run.values
    build_solid(template, cad, v, run, out, notebook, overrides, started, run_seconds)


def build_solid(template, cad, v, run, out, notebook, overrides, started, run_seconds):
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
    if solids != 1:
        raise ValueError(f"{template} body must be one connected CAD solid")
    record = dict(schema_version=1, template=template, engine="cadflow 0.2.0",
        source_sha256=hashlib.sha256(step.read_bytes()).hexdigest(),
        notebook_sha256=hashlib.sha256(Path(notebook).read_bytes()).hexdigest(),
        parameters={k: x for k,x in v.items() if k.isupper() and isinstance(x,(int,float,bool))},
        volume_mm3=volume(shape), parameter_overrides=overrides,
        cells=[dict(key=c.key, name=c.name, status=c.status) for c in run.cells],
        timings={"notebook_seconds":run_seconds,"total_seconds":time.monotonic()-started})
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

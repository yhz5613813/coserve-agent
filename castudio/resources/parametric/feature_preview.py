"""Run a CadFlow entry once and capture the exported solid's construction history."""
import bisect
import hashlib
import json
from pathlib import Path
import re
import runpy
import sys

def canonical(path):
    # Windows may spell the same local path with or without the extended prefix.
    resolved = Path(path).resolve()
    if sys.platform == "win32" and re.match(r"^\\\\\?\\[A-Za-z]:\\", str(resolved)):
        return Path(str(resolved)[4:])
    return resolved


entry = Path(sys.argv[1])
sys.argv = sys.argv[1:]
sys.path[0] = str(entry.parent)
workspace = canonical(Path.cwd())
markers = {}
for line, text in enumerate(entry.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
    match = re.match(r"\s*#\s*-+\s*feature:\s*(.*?)\s*-+\s*$", text, re.I)
    if match:
        markers[line] = match[1]
lines = list(markers)
operations = {"union": "合并", "cut": "切除", "intersect": "求交", "extrude": "拉伸",
              "fillet": "圆角", "chamfer": "倒角", "revolve": "旋转成形", "translate": "平移",
              "rotate": "旋转", "mirror": "镜像", "scale": "缩放", "cylinder": "圆柱", "box": "长方体",
              "sphere": "球体", "torus": "圆环", "cone": "圆锥", "shell": "抽壳", "loft": "放样",
              "closed_wire": "闭合轮廓", "face": "构面", "fit_surface": "曲面拟合", "blend_surface": "过渡曲面",
              "sweep": "扫掠", "smooth_fillet": "光顺圆角", "sew": "缝合", "shell_to_solid": "形成实体"}
nodes = {}


def feature(frame):
    while frame:
        if frame.f_code.co_filename == str(entry):
            index = bisect.bisect_right(lines, frame.f_lineno)
            if index:
                return markers[lines[index - 1]]
        frame = frame.f_back
    return ""


def history(body):
    result, indices = [], {}
    def visit(shape, delta=(0,0,0)):
        key = (id(shape),delta)
        if key in indices:
            return indices[key]
        op, a, section = recipes[id(shape)]
        if op == 'translate':
            return visit(a['shape'],tuple(d+a[k] for d,k in zip(delta,'xyz')))
        if op in ('box','cylinder'):
            dims = [float(a[k]) for k in (('width','depth','height') if op=='box' else ('radius','height'))]
            base = list(delta)
            if op=='box':
                base[0] += dims[0]/2
                base[1] += dims[1]/2
            node = dict(op=op,dims=dims,base=base,axis=[0,0,1])
        else:
            keys = {'cut':('body','tool'),'union':('left','right')}[op]
            node = dict(op=op,inputs=[visit(a[k],delta) for k in keys])
        node['label'] = re.sub(r'[^\w]', '_', section)[:48]
        indices[key] = len(result)
        result.append(node)
        return indices[key]

    def curve(shape):
        op, a, _ = recipes[id(shape)]
        if op=='circle_profile' and tuple(a['normal'])==(0,0,1):
            return dict(kind='circle',center=list(a['center']),radius=a['radius'])
        if op in ('polyline','interpolate') and not a.get('closed') and not a.get('periodic'):
            points = [list(p) for p in a['points']]
            if len(points)==2 or op=='interpolate':
                return dict(kind='line' if len(points)==2 else 'spline',points=points)
        raise ValueError('unsupported section')

    op, a, section = recipes[id(body)]
    if op in ('loft','sweep') and not a['solid']:
        shapes = a['profiles'] if op=='loft' else [a['profile'],a['path']]
        return dict(version=1,surface=dict(op=op,curves=[curve(x) for x in shapes]))
    visit(body)
    return dict(version=1,nodes=result)


recipes = {}


def capture(body, path):
    model = canonical(path).relative_to(workspace).as_posix()
    folder = workspace / ".cadflow-preview"
    folder.mkdir(exist_ok=True)
    try:
        tree = history(body)
        key = hashlib.sha256(canonical(path).read_bytes()).hexdigest()
        (folder/(key+'.json')).write_text(json.dumps(dict(source_sha256=key,native_tree=tree),
                                                       allow_nan=False),encoding='utf8')
    except (KeyError, TypeError, ValueError, OverflowError, RecursionError):
        pass
    chain = []
    while id(body) in nodes:
        shape, parent, name, section, owner = nodes[id(body)]
        chain.append((shape, (name + (" · " + section if section else ""))[:120], section, owner))
        body = parent
    if not chain:
        return
    chain.reverse()
    folder = workspace / ".cadflow-preview"
    folder.mkdir(exist_ok=True)
    count = min(24, len(chain))
    names = []
    size = 0
    for i in range(count):
        shape, label, _, _ = chain[round(i * (len(chain) - 1) / max(1,count - 1))]
        if not shape.topology.get("faces"):
            continue
        target = folder / f"{len(names)}.stl"
        shape.export_stl(str(target))
        size += target.stat().st_size
        if size > 32 * 1024 * 1024:
            return
        names.append(label)
    index = dict(model=model, names=names)
    (folder / "index.json").write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")
    if markers and len(chain) <= 64:
        # Keep only surviving faces. A later cut may trim an existing face
        # without changing its bounding box. Never assume STEP keeps face order.
        owners = {}
        for i, (shape, _, section, owner) in enumerate(chain):
            if i + 1 < len(chain) and chain[i + 1][2] == section:
                continue
            if not shape.topology.get("faces"):
                continue
            if shape.topology["faces"] > 512:
                owners = {}
                break
            boxes = [tuple(round(x, 5) for x in face.bbox) for face in owner.faces(shape)]
            owners = {box: owners.get(box, section) for box in boxes}
        index["regions"] = [[name, *box] for box, name in owners.items() if name]
        (folder / "index.json").write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")


def trace(frame, event, result):
    if event != "return" or frame.f_globals.get("__name__") != "cadflow.frontend":
        return
    op = frame.f_code.co_name
    args = frame.f_locals
    owner = args.get("self")
    if type(owner).__name__ == "Shape" and op == "export_step":
        try:
            capture(owner, args["path"])
        except Exception as error:
            print(f"Feature preview unavailable: {error}", file=sys.stderr)
    elif type(owner).__name__ == "Model" and type(result).__name__ == "Shape":
        # Follow the primary body. A tool contributes its feature name, never a standalone frame.
        parent = args.get("body", args.get("left", args.get("shape")))
        keys = ('width','height','depth','radius','body','tool','shape','left','right','x','y','z',
                'profiles','profile','path','solid','center','normal','points','closed','periodic')
        recipes[id(result)] = (op,{k:args[k] for k in keys if k in args},feature(frame.f_back))
        if parent is None:
            candidates = args.get("profiles") or args.get("faces") or ()
            parent = args.get("shell", args.get("profile",args.get("face_a")))
            if parent is None and candidates:
                parent = candidates[0]
        tool = args.get("tool", args.get("right"))
        section = nodes[id(tool)][3] if id(tool) in nodes else ""
        if result is not parent:
            nodes[id(result)] = (result, parent, operations.get(op, op), section or feature(frame.f_back), owner)


sys.setprofile(trace)
try:
    runpy.run_path(str(entry), run_name="__main__")
finally:
    sys.setprofile(None)

"""Cross-check sketch charts, line endpoints and cylindrical face trims in H-055."""
from math import dist, isfinite, tau
from struct import unpack

from catre.bore56 import Blind, data_packet, LINE, POINT, PLANE, SECTION
from catre.cgm_check import objects, counted, face_cycles, decode_targets, payload
from catre.scope import allocations, need
from catre.spec_stream import ref
from tools.mixed55 import Experiment, read_regions

EPS = 1e-8


def trims(raw):
    region = read_regions(raw)[20]
    book = objects(region.payload)
    offsets = {f.tag: region.offset+f.start for f in allocations(region.payload)}
    walls = {}
    for i, (kind, data) in book.items():
        if kind != 40:
            continue
        need(len(data) == 82, 'unsupported cylinder size')
        x,y,z,axis,su,sv,r,u0,u1,v0,v1,flag = unpack('<3dB7dB',data)
        need((axis,su,sv,flag) == (46,1,1,7) and all(map(isfinite,(x,y,z,r,u0,u1,v0,v1)))
             and r > 0 and abs(u1-u0-tau*r) < EPS and v0 < v1, 'cylinder domain')
        walls[i] = dict(tag=i, allocation=offsets[i], xy=[x,y], radius=r, z=z,
                        domain_z=[z+v0,z+v1], faces=[])
    for face, (kind, data) in book.items():
        if kind != 95:
            continue
        refs,_ = counted(face,data)
        if refs[0] not in walls:
            continue
        (surface, cycle), = face_cycles(book,face)
        wall = walls[surface]
        levels = []
        need(len(cycle) == 4, 'unsupported wall loop')
        for _,_,_,curve,_ in cycle:
            (target,), curve_data = decode_targets(curve,payload(book,curve,24),1)
            need(target == surface, 'curve support')
            if curve_data[:2] == b'\x02\0':
                need(len(curve_data) == 26, 'rim curve')
                v,lo,hi = unpack('<3d',curve_data[2:])
                z = wall['z']+v
                need(abs(hi-lo-wall['radius']*tau/2) < EPS and
                     wall['domain_z'][0]-EPS <= z <= wall['domain_z'][1]+EPS, 'rim extent')
                levels.append((z,curve))
            else:
                need((curve_data[:2], len(curve_data)) in ((bytes(2),50),(bytes((1,0)),26)), 'side curve')
        need(len(levels)==2 and levels[0][0]!=levels[1][0], 'rim levels')
        ordered = sorted(levels)
        wall['faces'].append(dict(tag=face, curves=[c for _,c in ordered],
                                  z=[v for v,_ in ordered]))
    for wall in walls.values():
        a,b = wall['faces']
        need(dist(a['z'],b['z']) < EPS, 'faces disagree')
        wall['trim_z'] = a['z']
    return list(walls.values())


def inspect_hole(e, hole, walls):
    center = tuple(hole['point']['xy'])
    position, section = hole['position']['ea'], hole['section']['ea']
    blocks = {}
    def packet(k,label,header,count):
        data, base = e.value(k)
        field = ref(e.w, 'DataBloc') + (b'\xd5\x40' if header==PLANE else b'\xd5\x3d')
        values,a,b = data_packet(data,field,header,count)
        blocks[label] = (k,base+a,base+b,data[a:b])
        return values

    def chart(sk,label,header):
        k = e.fields(sk)['AbsoluteAxis']
        need(e.owners[k] == sk and e.rows[k].kind == 'SketchSupport', 'support owner')
        return packet(k,label,header,9)

    need(chart(position,'xy_frame',PLANE) == (1,0,0,0,1,0,0,0,0), 'position chart')
    need(chart(section,'section_frame',SECTION) == (0,0,1,1,0,0,*center,0), 'section chart')
    need(packet(hole['point']['ea'],'position',POINT,2) == center, 'position')
    points = hole['section_points']
    simple = len(points)==3
    labels = ['foot','corner','entry'] if simple else [f'p{i}' for i in range(len(points))]
    for p,label in zip(points,labels,strict=True):
        need(packet(p['ea'],label,POINT,2) == tuple(p['xy']), 'point disagreement')
    segments = {}
    for i in e.groups[section]:
        if e.rows[i].kind == '2DLine':
            f = e.fields(i)
            segments[f['StartPoint'],f['EndPoint']] = i
    for j,(a,b) in enumerate(zip(points,points[1:])):
        k = segments.pop((a['ea'],b['ea']))
        label = ['bottom','wall'][j] if simple else f'line{j}'
        u,v,du,dv,t0,t1,marker = packet(k,label,LINE,7)
        need(marker==1 and t1>t0 and abs(du*du+dv*dv-1)<EPS, 'line domain')
        for t,p in [(t0,a),(t1,b)]:
            need(dist((u+t*du,v+t*dv),p['xy']) < EPS, 'endpoint disagreement')
    need(not segments, 'extra segment')
    depth = hole['length']['mm']
    radius = hole['diameter']['mm']/2
    shoulder = hole.get('counterbore_depth',{}).get('mm',0)
    expected = [(radius,shoulder,depth)]
    if shoulder:
        expected.append((hole['counterbore_diameter']['mm']/2,0,shoulder))
    found = []
    for r,low,high in expected:
        wall, = [w for w in walls if dist(center,w['xy'])<EPS and abs(w['radius']-r)<EPS]
        need(dist(wall['trim_z'],[low,high])<EPS, 'stored bore depth')
        found.append(wall['tag'])
    if simple:
        regenerated = Blind(*center,2*radius,depth).packets()
        need(regenerated == {k:v[3] for k,v in blocks.items()}, 'regenerated packet mismatch')
    return dict(hole=hole['operation']['ea'], section=section, wall_tags=found,
                lines=len(points)-1, reproduced=len(blocks) if simple else None,
                spans={k:[i,a,b] for k,(i,a,b,_) in blocks.items()})


def inspect(raw):
    e = Experiment(raw)
    holes = [r for r in e.run()['records'] if r['kind']=='Hole']
    need(holes, 'no holes')
    walls = trims(raw)
    results = [inspect_hole(e,h,walls) for h in holes]
    tags = [i for h in results for i in h['wall_tags']]
    need(len(tags)==len(set(tags)), 'reused wall')
    return dict(holes=results, walls=walls)

"""Run with python -B tests/independent-relations.py from castudio.

CATRE_CHECKOUT selects the trusted generator for writer tests. With --fixtures
NEW_DIRECTORY, emit fresh candidates and print independent native edit targets.
Use --design-fixture NEW.CATPart for a translated V2 design with linked points.
Use --multi-fixture NEW_DIRECTORY for a fresh multi-input part and independent edit targets.
With --verify BEFORE AFTER '{"Thickness":14.25}', check saved length dependencies.
No command opens CATIA.
"""
import json
import math
import os
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1] / 'scripts'))
import b33_datums_reader as reader
from independent_model import Feature
from independent_design import compile_design
from b33_datums_design import skeleton
from test_independent_design import combination, node, record, shared_reach
from independent_relations import read, verify_edit

ARCHIVE = HERE.parents[3] / 'docs/design/M-004/V5-plugin-1.6.0-validation.zip'
CHECKOUT = os.environ.get('CATRE_CHECKOUT')
if CHECKOUT:
    sys.path.insert(0, str(Path(CHECKOUT).resolve()))
    from b33_datums_part import attach as add_datums
    from independent_relations_writer import attach, attach_design
    from independent_writer import generate


@unittest.skipUnless(ARCHIVE.is_file(), 'local native validation archive required')
class Native(unittest.TestCase):
    def test_saved_history_edits(self):
        cases = [
            ('affine', {'H001_THICKNESS_T': 12}, 51, 7),
            ('graph_boss', {'H002_positionX_X': 18, 'H004_radius_D': 12}, 56, 12),
            ('twin', {'H002_radius_D': 16, 'H002_positionX_P': 38}, 53, 14)]
        with zipfile.ZipFile(ARCHIVE) as archive:
            for case, edits, count, changed in cases:
                with self.subTest(case=case):
                    a, b = [archive.read(f'history/{case}/{state}.CATPart') for state in ('initial', 'edited')]
                    graph = read(b)
                    self.assertEqual(len(graph['formulas']), count)
                    targets = verify_edit(a, b, edits)
                    self.assertEqual(len(targets), changed)
                    dimensions = [graph['lengths'][i] for i in targets]
                    self.assertTrue(any(d['feature_kind'] == 'GSMPoint' for d in dimensions))
                    self.assertTrue(any(d['feature_kind'] in ('Pad', 'PRTSketch') for d in dimensions))
                    with self.assertRaises(ValueError):
                        verify_edit(b, a, edits)

    def test_skeleton_and_solid(self):
        with zipfile.ZipFile(ARCHIVE) as archive:
            graph = read(archive.read('skeleton/layout.CATPart'))
        self.assertEqual(len(graph['parameters']), 13)
        self.assertEqual(len(graph['formulas']), 94)
        kinds = {graph['lengths'][i]['owner_kind'] for i in graph['formulas']}
        self.assertEqual(kinds, {'Limit', 'ConstraintDYS', 'GSMPointCoord', 'GSMPlaneOffset'})


def candidates():
    """Different solid histories. Every edit starts from its own unchanged candidate."""
    base = generate([Feature('Pad', 'box', (91.25, 37.125), 11.75)])[0]
    height, = (n for n, d in read(base)['lengths'].items() if d['feature_kind'] == 'Pad')
    yield 'block', base, {'Thickness': 11.75}, {height: dict(name='Thickness')}, [
        ({'Thickness': 14.25}, 91.25*37.125*14.25)]

    base = generate([Feature('Pad', 'cylinder', (27.625,), 8.125)])[0]
    base = add_datums(base, dict(version=1, units='mm', sets=[dict(name='Inspection', items=[
        dict(type='point', id='probe', name='Top witness', at=[-12.75, 0, 8.125])])]))[0]
    bindings = {n: dict(name='Rise') for n, d in read(base)['lengths'].items()
                if d['feature_kind'] == 'Pad' or d['role'] == 'Z'}
    yield 'witness', base, {'Rise': 8.125}, bindings, [({'Rise': 10.625}, math.pi*27.625**2*10.625)]

    base = generate([Feature('Pad', 'box', (119, 71), 18), Feature('Pocket', 'cylinder', (5,), 9, -25, 6),
                     Feature('Pocket', 'cylinder', (5,), 9, 25, 6)])[0]
    bindings = {}
    for n, d in read(base)['lengths'].items():
        if d['feature_kind'] == 'Pad':
            bindings[n] = dict(name='Stock')
        elif d['feature_kind'] == 'Pocket':
            bindings[n] = dict(name='Stock', offset_mm=-9)
        elif d['role'] == 'Radius':
            bindings[n] = dict(name='Bore', scale=0.5)
    yield 'paired', base, {'Stock': 18, 'Bore': 10}, bindings, [
        ({'Stock': 21}, 119*71*21 - 2*math.pi*5**2*12),
        ({'Bore': 13}, 119*71*18 - 2*math.pi*6.5**2*9)]


@unittest.skipUnless(CHECKOUT, 'set CATRE_CHECKOUT to the isolated generator')
class Generated(unittest.TestCase):
    def test_ordered_length_vector_and_cancellation_tolerance(self):
        _, base, _, bindings, _ = next(candidates())
        height, = bindings
        users = {f'Input{i}': i for i in range(16)}
        terms = [dict(name=name, scale=-0.5 if i % 2 else 1.25)
                 for i, name in enumerate(reversed(users))]
        offset = 11.75 - sum(users[t['name']]*t['scale'] for t in terms)
        data, graph = attach(base, users, {height: dict(terms=terms, offset_mm=offset)})
        formula = graph['formulas'][height]
        self.assertEqual(formula['inputs'], [graph['parameters'][name] for name in reversed(users)])
        self.assertTrue(all(formula['body'].count(f'#{i}_') == 1 for i in range(1, 17)))
        self.assertEqual(read(data)['lengths'][height]['value_mm'], 11.75)
        # Simulate damage without changing the stored vector length or any numeric values.
        body = formula['body'].encode()
        with self.assertRaises(ValueError):
            read(data.replace(body, body.replace(b'#16_', b'#15_')))
        for bad in [terms[:1], terms+[terms[0]], terms[:-1]+[terms[0]],
                    terms[:-1]+[dict(terms[-1], scale=0)], terms[:-1]+[dict(terms[-1], scale=math.inf)]]:
            with self.assertRaises(ValueError):
                attach(base, users, {height: dict(terms=bad, offset_mm=offset)})
        roots = dict(A=1000000, B=999988.25)
        pair = [dict(name='A', scale=1), dict(name='B', scale=-1)]
        attach(base, roots, {height: dict(terms=pair, offset_mm=1e-6)})
        for offset in (3e-6, math.nan):
            with self.assertRaises(ValueError):
                attach(base, roots, {height: dict(terms=pair, offset_mm=offset)})

    def test_dimensions_and_datums(self):
        for key, base, users, bindings, _ in candidates():
            with self.subTest(key=key):
                data, graph = attach(base, users, bindings)
                before, after = reader.streams(base), reader.streams(data)
                for stream in ('geometry', 'history', 'visible'):
                    self.assertEqual(before[stream], after[stream])
                doc = reader.read(data)
                self.assertFalse(doc.unsupported)
                self.assertEqual(len(doc.driven), int(key == 'witness'))
                self.assertEqual(len(graph['formulas']), {'block': 1, 'witness': 2, 'paired': 5}[key])
                self.assertEqual(set(graph['parameters']), users.keys())
                self.assertEqual(graph['formulas'].keys(), bindings.keys())
                for n, binding in bindings.items():
                    self.assertEqual(graph['formulas'][n]['inputs'], [graph['parameters'][binding['name']]])
                with self.assertRaises(ValueError):
                    attach(data, users, bindings)

    def test_wrong_target_and_stale_value(self):
        _, base, users, bindings, _ = next(candidates())
        with self.assertRaises(ValueError):
            attach(base, users, {0: dict(name='Thickness')})
        with self.assertRaises(ValueError):
            attach(base, {'Thickness': 19}, bindings)
        with self.assertRaises(ValueError):
            attach(base, users, {next(iter(bindings)): dict(name='Thickness', scale=0)})

    def test_corrupt_relationships(self):
        _, base, users, bindings, _ = next(candidates())
        data, graph = attach(base, users, bindings)
        spec = reader.Features(reader.streams(data)['spec'])
        target, = bindings
        relation = spec.target(graph['formulas'][target]['serial'])
        activity, = (x for x in spec.rows.values() if x.kind == 'Boolean' and x.parents == (relation.serial,))
        user = spec.target(graph['parameters']['Thickness'])
        for row, index, pos in [(activity, 0, -3), (user, 0, -4), (spec.target(target), 1, -2),
                                (relation, 1, -3), (relation, 1, -2)]:
            packet = row.raw[index]
            self.assertEqual(data.count(packet), 1)
            damaged = bytearray(packet)
            damaged[pos] ^= 1
            with self.subTest(row=row.kind, pos=pos), self.assertRaises(ValueError):
                read(data.replace(packet, damaged))


def design(reverse=False):
    # Equal widths and equal absolute offsets intentionally identify no target by value.
    blank = node('raw', 'make_box_rsolid', dict(width=84, height=84, depth=17, bottom_face_center=[39,-22,3]))
    blank.update(parameter_refs={'width':['Span'], 'height':['Across'], 'depth':['Gauge']},
                 direct_parameters={'width':'Span', 'height':'Across', 'depth':'Gauge'})
    tools = []
    for key, sign, height in [('alpha', -1, 30), ('beta', 1, 7)]:
        tool = node(key, 'make_cylinder_rsolid', dict(radius=4.5, height=height, axis=[0,0,1],
                    bottom_face_center=[39+sign*16,-6,3]))
        tool.update(parameter_refs={'radius':['Size'], 'bottom_face_center.0':['Spacing']},
                    parameter_affines={'radius':dict(parameter='Size', scale=0.5, offset_mm=0.5),
                                       'bottom_face_center.0':dict(parameter='Spacing', scale=sign, offset_mm=39)})
        tools.append(tool)
    if reverse:
        tools.reverse()
    result = record(blank, *tools, node('remove', 'make_cut_rsolid', dict(tool_count=len(tools)),
                    'raw', *(t['id'] for t in tools)))
    result['parameters'] = [dict(name='Gauge', value=1.7, unit='cm', unit_scale=10),
                            dict(name='Span', value=84), dict(name='Across', value=84),
                            dict(name='Size', value=8), dict(name='Spacing', value=16)]
    return result


def combination_design(reverse=False):
    blank = node('blank', 'make_box_rsolid', dict(width=124, height=78, depth=18, bottom_face_center=[13,-9,0]))
    blank.update(parameter_refs={'depth':['T']}, direct_parameters={'depth':'T'})
    front = node('front', 'make_cylinder_rsolid', dict(radius=5, height=6, axis=[0,0,-1],
                                                      bottom_face_center=[-10,6,18]))
    front.update(parameter_refs={'height':['D'], 'bottom_face_center.2':['T']},
                 direct_parameters={'height':'D', 'bottom_face_center.2':'T'})
    back = node('back', 'make_cylinder_rsolid', dict(radius=3.5, height=8, axis=[0,0,1],
                                                    bottom_face_center=[44,-20,0]))
    for tool, scale in ((front, -0.5), (back, 0.5)):
        tool['parameter_refs']['bottom_face_center.0'] = ['Shift', 'Span']
        tool['parameter_combinations'] = {'bottom_face_center.0':dict(
            terms=[dict(parameter='Shift', scale=1), dict(parameter='Span', scale=scale)], offset_mm=13)}
    order = ['back', 'front'] if reverse else ['front', 'back']
    result = record(blank, front, back, node('remove', 'make_cut_rsolid', dict(tool_count=2), 'blank', *order))
    result['parameters'] = [dict(name='D', value=6), dict(name='T', value=1.8, unit='cm', unit_scale=10),
                            dict(name='Span', value=54), dict(name='Shift', value=4)]
    return result


def from_design(rec, *, datums=False, holes=False, pocket_origin=None):
    features, meta = compile_design(rec)
    data = generate(features, native_holes=holes, pocket_origin=pocket_origin)[0]
    if datums:
        data = add_datums(data, skeleton(features, meta))[0]
    return attach_design(data, features, meta)


def repeated_heading():
    rec = combination_design()
    stock, front, back, cut = rec['nodes']
    first = node('first', 'make_cut_rsolid', dict(tool_count=1), stock['id'], front['id'])
    rec['nodes'].insert(-1, first)
    cut.update(inputs=[first['id'], back['id']], params=dict(tool_count=1))
    for n in (stock, first, cut):
        n.update(id_source='section', label='Mounting plate')
    front.update(id_source='section', label='Pivot')
    back.update(id_source='section', label='Locator')
    return rec


class SolidNames(unittest.TestCase):
    def test_fixed_rectangle_history_folds_wire_and_edges_into_the_pad(self):
        from test_independent_design import graph_rectangle
        history = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_history_features']
        _, meta = compile_design(graph_rectangle())
        spec = SimpleNamespace(target=str, alias={'1':'Plate', '2':'Outline'}.__getitem__)
        chain = [SimpleNamespace(operation=1, sketch=2, kind='Pad')]
        row, = history(spec, chain, meta['features'], dict(parameters={}, formulas={}))
        self.assertEqual(row, dict(step=1, kind='pad', sourceId='prism', placements=[], treeName='Plate',
                                   label='Plate', sketchName='Outline', driverInputs=[],
                                   profileSources=[dict(sourceIds=['face','outline','ab','dc','cb','da'], placements=[])]))

    def test_profile_tool_history_and_titles_follow_the_consumer(self):
        from independent_solid_edits import mark_headings, solid_names
        from test_independent_design import centered
        history = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_history_features']
        blank, stock = centered()
        blank.update(parameter_refs={'height':['T']}, direct_parameters={'height':'T'})
        circle = node('Pivot', 'circle_profile', dict(center=[0,0,0], normal=[0,0,1], radius=3))
        circle.update(parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
        prism = node('tool', 'extrude', dict(x=0,y=0,z=12), 'Pivot')
        move = node('move', 'translate', dict(x=12,y=0,z=-1), 'tool')
        cut = node('remove', 'cut', {}, 'stock', 'move')
        cut['role'] = 'hole'
        rec = record(blank, stock, circle, prism, move, cut)
        rec['parameters'] = [dict(name='T', value=9), dict(name='R', value=3)]
        features, meta = compile_design(rec)
        report = dict(parameters_mm={'T':9,'R':3}, source_parameters={'T':'Gauge','R':'Size'},
                      bindings=[dict(target=7, relation=9, name='T', datum=False, fields=['height'], feature_index=0),
                                dict(target=8, relation=10, name='R', datum=False, fields=['radius'], feature_index=1)])
        self.assertEqual(solid_names(features, meta, report)[0][1], 'Through bore')
        mark_headings(meta, ['Pivot'])
        self.assertEqual(solid_names(features, meta, report),
                         (['stock','Pivot through bore'], {'T':'stock - thickness','R':'Pivot through bore - radius'}))
        self.assertEqual(solid_names(features, meta, report, profile_titles=False)[0][1], 'Through bore')
        meta['sources']['stock']['label'] = 'Pivot'
        self.assertEqual(solid_names(features, meta, report)[0], ['Pivot','Through bore'])
        for key, title in [('tool','Bearing'), ('move','Front'), ('remove','Guide')]:
            meta['sources'][key].update(id_source='section', label=title)
            self.assertEqual(solid_names(features, meta, report)[0][1], title + ' through bore')

        spec = SimpleNamespace(target=str, alias={'1':'Stock','2':'Sketch','3':'Guide through bore'}.__getitem__)
        chain = [SimpleNamespace(operation=1, sketch=2, kind='Pad'), SimpleNamespace(operation=3, sketch=None, kind='Hole')]
        graph = dict(parameters={'Gauge':5,'Size':6},
                     formulas={7:dict(serial=9, inputs=[5], name='Thickness'), 8:dict(serial=10, inputs=[6], name='Diameter')},
                     lengths={7:dict(feature=1, owner_kind='Pad'), 8:dict(feature=3, owner_kind='Hole')})
        pad, hole = history(spec, chain, meta['features'], graph, report)
        self.assertNotIn('profileSources', pad)
        self.assertEqual(hole, dict(step=2, kind='hole', sourceId='remove', primitiveId='tool', placements=['move'],
                                    treeName='Guide through bore', label='Guide through bore',
                                    profileSources=[dict(sourceIds=['Pivot'], placements=[])],
                                    driverInputs=[dict(name='R', formula='Diameter')]))

    def test_sparse_placement_keeps_the_local_label_and_occurrence_path(self):
        feature = Feature('Pad', 'box', (18, 12), 5)
        edit = dict(source_id='primitive', operation_id='primitive', transform_ids=['local', 'outer', 'assembly'])
        sources = {'local': dict(inputs=['primitive'], label='支架'), 'outer': dict(inputs=['local']),
                   'assembly': dict(inputs=['union'], label='Assembly')}
        meta = dict(features=[edit], sources=sources)
        axis = next(i for i in skeleton([feature], meta)['sets'][0]['items'] if i['type'] == 'line')
        self.assertEqual(axis['name'], '支架 axis')
        self.assertEqual(axis['id'], 'assembly/outer/local/primitive.axis')

    def test_only_private_studio_headings_override_variable_identity(self):
        from independent_solid_edits import solid_names
        headings = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_studio_headings']
        rec = repeated_heading()
        for n in rec['nodes'][1:3]:
            n.update(id_source='name', label=n['id'])
        features, meta = compile_design(rec)
        report = dict(bindings=[], parameters_mm={})
        with tempfile.TemporaryDirectory() as folder, patch.object(Path, 'cwd', return_value=Path(folder).resolve()):
            manifest = Path(folder) / 'manifest.json'
            manifest.write_text(json.dumps(dict(design_record=rec, design_capture={'heading_ids':['back']})))
            self.assertIsNone(headings(True, manifest, meta))
            sidecar = manifest.with_name('headings.json')
            sidecar.write_text('["front"]')
            self.assertIsNone(headings(False, manifest, meta))
            self.assertEqual(solid_names(features, meta, report)[0], ['Base plate', 'Blind bore', 'Blind bore (2)'])
            sidecar.write_text('["back","unknown"]')
            with self.assertRaisesRegex(ValueError, 'heading IDs'):
                headings(True, manifest, meta)
            sidecar.write_text('["front"]')
            self.assertEqual(headings(True, manifest, meta), ['front'])
        self.assertEqual(solid_names(features, meta, report)[0], ['Base plate', 'front blind bore', 'Blind bore'])
        self.assertEqual(solid_names(features, meta, report, previous=True)[0], ['Base plate', 'Blind bore', 'Blind bore (2)'])
        self.assertEqual(compile_design(rec)[0], features)
        self.assertNotIn('label_source', rec['nodes'][1])

    def test_repeated_stock_heading_uses_only_each_cutters_purpose(self):
        from independent_solid_edits import solid_names
        rec = repeated_heading()
        report = dict(bindings=[dict(datum=False, name='D', feature_index=1, fields=['height'])], parameters_mm={'D':6})
        compiled = compile_design(rec)
        self.assertEqual(solid_names(*compiled, report),
                         (['Base plate', 'Pivot blind bore', 'Locator blind bore'], {'D':'Pivot blind bore - depth'}))
        generic = (['Base plate', 'Blind bore', 'Blind bore (2)'], {'D':'Blind bore - depth'})
        self.assertEqual(solid_names(*compiled, report, previous=True), generic)
        for tool in rec['nodes'][1:3]:
            tool['id_source'] = 'auto'
            del tool['label']
        self.assertEqual(solid_names(*compile_design(rec), report), generic)


@unittest.skipUnless(CHECKOUT, 'set CATRE_CHECKOUT to the isolated generator')
class WorkbenchNames(unittest.TestCase):
    def test_nested_tool_titles_follow_each_occurrence_and_replay_old_names(self):
        from independent_revision import revise_design
        from independent_solid_edits import checked_changes, solid_names
        from test_independent_design import shared
        rec = shared(16, 6)
        for index, title in [(5, 'Return'), (3, 'Supply')]:
            seat, cut = rec['nodes'][index:index+2]
            seat.update(id_source='section', label=title)
            turn = node(seat['id'] + '_turn', 'rotate', dict(origin=[0,0,0], axis=[0,0,1], degrees=23), seat['id'])
            cut['inputs'][1] = turn['id']
            rec['nodes'].insert(index+1, turn)
        assembly = node('assembly', 'translate', dict(x=4,y=-3,z=1), rec['root'])
        assembly.update(id_source='section', label='Installation')
        rec['nodes'].append(assembly)
        rec['root'] = assembly['id']
        features, meta = compile_design(rec)
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        opts = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=True,
                    link_parameters=True, allow_independent=True)
        data, info = document(features, meta, **opts)
        links = info['parameter_links']
        self.assertEqual([row['treeName'] for row in links['history_features']][1:],
                         ['Supply through bore', 'Return through bore'])
        self.assertEqual(links['source_parameters']['Diameter'], 'Shared - Supply through bore - diameter')
        _, updated, revised, _ = revise_design(rec, {'Diameter':7}, link_report=links)
        with patch('independent_solid_edits.solid_names', side_effect=lambda *args: solid_names(*args, local_titles=False)):
            old, old_info = document(updated, revised, **opts)
        self.assertEqual(old_info['parameter_links']['source_parameters']['Diameter'], 'Shared - Through bore - diameter')
        saved = read(old)
        self.assertEqual(read(data)['formulas'].keys(), saved['formulas'].keys())
        before, baseline = document(features, meta, saved_graph=saved, **opts)
        self.assertEqual(checked_changes(before, old, rec, baseline['parameter_links'], saved_graph=saved), {'Diameter':7})

    def test_profile_radius_edit_replays_both_title_generations(self):
        from independent_solid_edits import checked_changes, solid_names
        from independent_revision import revise_design
        from test_independent_design import centered
        circle = node('ring', 'circle_profile', dict(center=[12,7,0], normal=[0,0,1], radius=3))
        circle.update(id_source='section', label='Bearing', parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
        prism = node('tool', 'extrude', dict(x=0,y=0,z=6), 'ring')
        rec = record(*centered(), circle, prism, node('remove','cut',{},'stock','tool'))
        rec['parameters'] = [dict(name='R', value=3)]
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        opts = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=False,
                    link_parameters=True, allow_independent=True)
        features, meta = compile_design(rec)
        _, updated, revised, _ = revise_design(rec, {'R':4})
        for titles, label in [(False,'Blind bore'), (True,'Bearing blind bore')]:
            with patch('independent_solid_edits.solid_names', side_effect=lambda *args: solid_names(*args, profile_titles=titles)):
                after, info = document(updated, revised, **opts)
            row = info['parameter_links']['history_features'][1]
            self.assertEqual(row['profileSources'], [dict(sourceIds=['ring'], placements=[])])
            self.assertEqual(row['treeName'], label)
            saved = read(after)
            before, baseline = document(features, meta, saved_graph=saved, **opts)
            self.assertEqual(checked_changes(before, after, rec, baseline['parameter_links'], saved_graph=saved), {'R':4})

    def write(self, rec, *, workbench=True, references=True):
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        data, info = document(*compile_design(rec), positioned_pockets=False, pocket_origin=None,
                              reference_skeleton=references, link_parameters=True, allow_independent=workbench)
        return read(data), info['parameter_links']

    def blank(self, width='LENGTH', depth='CS_WIDTH'):
        raw = node('blank', 'make_box_rsolid', dict(width=100, height=60, depth=20, bottom_face_center=[0,0,0]))
        raw.update(parameter_refs={'width':[width], 'height':[depth]}, direct_parameters={'width':width, 'height':depth})
        rec = record(raw)
        rec['parameters'] = [dict(name=width,value=100), dict(name=depth,value=60)]
        return rec

    def test_native_labels_and_stable_revision(self):
        from independent_revision import revise_design
        rec = self.blank()
        graph, links = self.write(rec, references=False)
        aliases = {'LENGTH':'blank - X span', 'CS_WIDTH':'blank - Y span'}
        self.assertEqual(links['source_parameters'], aliases)
        self.assertEqual(set(graph['parameters']), set(aliases.values()))
        self.assertEqual(links['parameters_mm'], {'LENGTH':100, 'CS_WIDTH':60})
        revised, _, _, _ = revise_design(rec, {'LENGTH':115}, link_report=links)
        updated, new_links = self.write(revised, references=False)
        self.assertEqual(new_links['source_parameters'], aliases)
        self.assertEqual(updated['lengths'][updated['parameters'][aliases['LENGTH']]]['value_mm'], 115)
        original, cli = self.write(rec, workbench=False, references=False)
        self.assertNotIn('source_parameters', cli)
        self.assertNotIn('history_features', cli)
        self.assertEqual(set(original['parameters']), set(aliases))

    def test_fixed_occurrences_and_nested_placements(self):
        blank = node('stock', 'box', dict(width=80, depth=50, height=12))
        tool = node('tool', 'cylinder', dict(radius=3, height=16))
        tool.update(parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
        inner = node('local', 'translate', dict(x=20, y=15, z=-2), 'tool')
        outer = node('assembly', 'translate', dict(x=4, y=2, z=0), 'local')
        rec = record(blank, tool, inner, outer, node('cut', 'cut', {}, 'stock', 'assembly'))
        rec['parameters'] = [dict(name='R', value=3)]
        _, links = self.write(rec, references=False)
        pad, pocket = links['history_features']
        self.assertEqual(pad['driverInputs'], [])
        self.assertEqual(pocket['placements'], ['assembly', 'local'])
        self.assertEqual(pocket['primitiveId'], 'tool')
        self.assertEqual([d['name'] for d in pocket['driverInputs']], ['R'])

    def test_nested_tool_groups_follow_occurrences_without_owning_drivers(self):
        from test_independent_design import centered
        tools = []
        for key, x, y in [('A',-30,4), ('B',-7,-8), ('C',13,11), ('D',34,-6)]:
            tool = node(key, 'cylinder', dict(radius=3, height=12))
            if key in ('A','C'):
                tool.update(parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
            tools.extend([tool, node('move'+key, 'translate', dict(x=x, y=y, z=-1), key)])
        # Operand order differs from both declaration order and geometric order.
        rec = record(*centered(), *tools, node('inner', 'union', {}, 'moveC', 'moveB'),
                     node('outer', 'union', {}, 'inner', 'moveA'), node('first', 'cut', {}, 'stock', 'outer'),
                     node('last', 'cut', {}, 'first', 'moveD'))
        rec['parameters'] = [dict(name='R', value=3)]
        _, links = self.write(rec, references=False)
        rows = links['history_features']
        self.assertEqual([r['sourceId'] for r in rows], ['raw','first','first','first','last'])
        self.assertEqual([r.get('primitiveId') for r in rows], [None,'C','B','A','D'])
        self.assertEqual([r.get('groupIds') for r in rows], [None,['outer','inner'],['outer','inner'],['outer'],None])
        self.assertEqual([r['placements'] for r in rows], [['stock'],['moveC'],['moveB'],['moveA'],['moveD']])
        self.assertEqual([[d['name'] for d in r['driverInputs']] for r in rows], [[],['R'],[],['R'],[]])

    def test_fixed_workbench_history_uses_only_existing_names(self):
        from catre.lineage import confirmed
        writer = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))
        document = writer['_solid_document']
        options = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=False, allow_independent=True)
        for case in ('none', 'unavailable', 'legacy', 'linked'):
            with self.subTest(case=case):
                rec = self.blank()
                if case == 'none':
                    rec = record(node('blank', 'box', dict(width=80, depth=40, height=12)))
                if case == 'unavailable':
                    rec['nodes'][0]['untraced_parameters'] = ['LENGTH','CS_WIDTH']
                features, meta = compile_design(rec)
                data, info = document(features, meta, link_parameters=case != 'none', legacy_capture=case == 'legacy', **options)
                if case == 'linked':
                    self.assertNotIn('history_features', info)
                    self.assertTrue(info['parameter_links']['history_features'][0]['driverInputs'])
                    self.assertIsNone(writer['_fixed_history'](data, features, meta['features']))
                    continue
                self.assertEqual(info['parameter_linkage'], 'none')
                if case == 'none':
                    self.assertNotIn('parameter_links', info)
                else:
                    self.assertNotIn('history_features', info['parameter_links'])
                    self.assertEqual(info['parameter_links']['bindings'], [])
                streams = reader.streams(data)
                step, = confirmed(streams['spec'], streams['history'])
                spec = reader.Features(streams['spec'])
                row, = info['history_features']
                self.assertEqual(row['treeName'], spec.alias(spec.target(step.operation)))
                self.assertEqual(row['sketchName'], spec.alias(spec.target(step.sketch)))
                self.assertEqual(row['driverInputs'], [])
                self.assertNotIn('groupIds', row)
                self.assertFalse(read(data)['formulas'])

    def test_collapsed_counterbore_has_no_fixed_occurrence_history(self):
        from test_independent_design import centered
        pilot = node('pilot', 'cylinder', dict(radius=3, height=7))
        head = node('head', 'cylinder', dict(radius=6, height=4))
        group = node('both', 'union', {}, 'head', 'pilot')
        at = node('at', 'translate', dict(x=16, y=-4, z=-1), 'both')
        rec = record(*centered(), pilot, head, group, at, node('cut', 'cut', {}, 'stock', 'at'))
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        _, info = document(*compile_design(rec), positioned_pockets=False, pocket_origin=None,
                           reference_skeleton=False, link_parameters=False, allow_independent=True)
        self.assertEqual(info['operations'], ['Pad','Hole'])
        self.assertNotIn('history_features', info)

    def test_hole_positioning_sketch_and_pocket_profile_replay(self):
        from copy import deepcopy
        from catre.lineage import confirmed
        blank = node('raw', 'make_box_rsolid', dict(width=80, height=50, depth=15, bottom_face_center=[0,0,0]))
        drill = node('drill', 'make_cylinder_rsolid', dict(radius=3, height=7, axis=[0,0,1], bottom_face_center=[12,7,0]))
        drill.update(parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
        rec = record(blank, drill, node('cut', 'make_cut_rsolid', dict(tool_count=1), 'raw', 'drill'))
        rec['parameters'] = [dict(name='R', value=3)]
        writer = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))
        features, edits = compile_design(rec)
        name = writer['_name_solid']
        for native, kind in ((True, 'Hole'), (False, 'Pocket')):
            with self.subTest(kind=kind):
                raw, _ = generate(features, native_holes=native)
                data, original = attach_design(raw, features, edits, parameter_names=writer['_parameter_names'])
                streams = reader.streams(data)
                step = confirmed(streams['spec'], streams['history'])[1]
                self.assertEqual(step.kind, kind)
                before = reader.read(data).spec
                sketch = before.target(step.sketch)
                self.assertEqual('MMAlias' in before.fields(sketch), not native)
                links = deepcopy(original)
                named = name(data, features, edits, links, None, history=True)
                after = reader.read(named).spec
                row = links['history_features'][1]
                self.assertEqual(row['kind'], kind.lower())
                self.assertEqual(row['treeName'], after.alias(after.target(step.operation)))
                self.assertNotEqual(row['treeName'], before.alias(before.target(step.operation)))
                target = (dict(owner='operation', dimension='diameter') if native
                          else dict(owner='sketch', dimension='radius'))
                self.assertEqual(row['driverInputs'], [dict(name='R', formula=f['name'], target=target)
                                                       for f in read(named)['formulas'].values()])
                self.assertTrue(row['driverInputs'])
                if native:
                    self.assertNotIn('sketchName', row)
                    self.assertEqual(sketch.raw, after.target(step.sketch).raw)
                else:
                    self.assertEqual(row['sketchName'], after.alias(after.target(step.sketch)))
                    self.assertNotEqual(row['sketchName'], before.alias(sketch))
                for saved in (data, named):
                    graph = read(saved)
                    replay = name(data, features, edits, deepcopy(original), graph['parameters'].keys(), graph)
                    self.assertEqual(replay, saved)

    def test_combined_formulas_and_skeleton_keep_source_proofs(self):
        rec = combination_design()
        graph, links = self.write(rec)
        aliases = links['source_parameters']
        self.assertEqual(aliases, {'T':'Shared - blank - thickness', 'D':'Blind bore - depth',
                                   'Span':'Shared - Blind bore - X spacing', 'Shift':'Shared - Blind bore - X shift'})
        self.assertTrue(links['combined_formula_count'])
        self.assertTrue(links['skeleton_parameters'])
        rows = links['history_features']
        self.assertEqual([(r['step'], r['sourceId'], r.get('primitiveId')) for r in rows],
                         [(1, 'blank', None), (2, 'remove', 'front'), (3, 'remove', 'back')])
        expected = [[] for _ in rows]
        targets = {
            ('ConstraintDYS', 'Offset'): dict(owner='sketch', dimension='offset'),
            ('Limit', 'StartLimit'): dict(owner='operation', dimension='start-limit'),
            ('Limit', 'EndLimit'): dict(owner='operation', dimension='end-limit'),
        }
        for use in links['bindings']:
            inputs = [graph['parameters'][aliases[t['name']]] for t in use.get('terms', [use])]
            self.assertEqual(graph['formulas'][use['target']]['inputs'], inputs)
            if not use['datum']:
                formula = graph['formulas'][use['target']]['name']
                length = graph['lengths'][use['target']]
                target = targets[length['owner_kind'], length.get('limit', length['role'])]
                expected[use['feature_index']].extend(dict(name=t['name'], formula=formula, target=target)
                                                      for t in use.get('terms', [use]))
        self.assertEqual([r['driverInputs'] for r in rows], expected)
        _, cli = self.write(rec, workbench=False)
        for field in ('semantic_limits','skeleton_parameters','bindings','parameters_mm','unavailable'):
            self.assertEqual(links[field], cli[field])

    def test_native_chinese_aliases_and_shared_scope(self):
        from catre.lineage import confirmed
        from independent_solid_edits import checked_changes
        from independent_revision import revise_design
        rec = combination_design()
        for node, label in zip(rec['nodes'], ('安装板', '定位孔', '定位孔')):
            node['label'] = label
        rec['parameters'][2]['label'] = '孔间距'
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        options = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=True,
                       link_parameters=True, allow_independent=True)
        data, info = document(*compile_design(rec), **options)
        links = info['parameter_links']
        native = links['source_parameters']
        self.assertEqual(native['Span'], 'Shared - 定位盲孔 - 孔间距')
        streams = reader.streams(data)
        chain = confirmed(streams['spec'], streams['history'])
        spec = reader.read(data).spec
        self.assertEqual([spec.alias(spec.target(s.operation)) for s in chain], ['安装板','定位盲孔','定位盲孔 (2)'])
        for row, step in zip(links['history_features'], chain, strict=True):
            self.assertEqual(row['kind'], step.kind.lower())
            self.assertEqual(row['treeName'], spec.alias(spec.target(step.operation)))
            self.assertEqual(row['label'], row['treeName'])
            self.assertEqual(row['sketchName'], spec.alias(spec.target(step.sketch)))
        self.assertEqual([spec.alias(spec.target(s.sketch)) for s in chain],
                         ['安装板 profile','定位盲孔 profile','定位盲孔 (2) profile'])
        _, features, provenance, _ = revise_design(rec, {'Span':56}, link_report=links)
        edited, _ = document(features, provenance, **options)
        self.assertEqual(checked_changes(data, edited, rec, links), {'Span':56})
        swapped = dict(native, Span=native['Shift'], Shift=native['Span'])
        history = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_history_features']
        with self.assertRaisesRegex(ValueError, 'source mismatch'):
            history(spec, chain, info['design_provenance']['features'], read(data), dict(links, source_parameters=swapped))
        with self.assertRaisesRegex(ValueError, 'parameter names differ'):
            checked_changes(data, edited, rec, dict(links, source_parameters=swapped))

    def test_heading_cannot_override_extent_or_claim_a_counterbore(self):
        rec = combination_design()
        for n, title in zip(rec['nodes'], ('Mounting plate (build)', 'pivot through bore (subtract)', '定位柱形沉孔')):
            n.update(id_source='section', label=title)
        _, links = self.write(rec)
        self.assertEqual(links['source_parameters']['D'], 'pivot blind bore - depth')
        self.assertEqual(links['source_parameters']['T'], 'Shared - Mounting plate - thickness')
        from independent_solid_edits import solid_names
        self.assertEqual(solid_names(*compile_design(rec), links)[0], ['Mounting plate','pivot blind bore','定位盲孔'])
        for n in rec['nodes']:
            n['label'] = 'Mounting plate (build)'
        _, shared = self.write(rec)
        self.assertEqual(solid_names(*compile_design(rec), shared)[0], ['Base plate','Blind bore','Blind bore (2)'])

    def test_saved_binding_identity_and_studio_heading_replay(self):
        from independent_solid_edits import checked_changes, mark_headings, solid_names
        from independent_revision import revise_design
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        opts = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=True,
                    link_parameters=True, allow_independent=True)
        rec = repeated_heading()
        rec['nodes'][1].update(id_source='name', label='front')
        features, meta = compile_design(rec)
        mark_headings(meta, ['front'])
        _, info = document(features, meta, **opts)
        self.assertEqual(info['parameter_links']['source_parameters']['D'], 'front blind bore - depth')
        _, updated, revised, _ = revise_design(rec, {'D':7}, link_report=info['parameter_links'])
        mark_headings(revised, ['front'])
        after, _ = document(updated, revised, **opts)
        saved = read(after)
        with self.assertRaisesRegex(ValueError, 'cannot be recovered'):
            document(*compile_design(rec), saved_graph=saved, **opts)
        before, baseline = document(features, meta, saved_graph=saved, **opts)
        self.assertEqual(checked_changes(before, after, rec, baseline['parameter_links'], saved_graph=saved,
                                         heading_ids=['front']), {'D':7})

        # Equal values and an identical name set cannot establish source identity.
        features, meta = compile_design(design())
        current, _ = document(features, meta, **opts)
        saved = read(current)
        def swapped(*args, **mode):
            labels, names = solid_names(*args)
            if mode.get('previous'):
                names['Across'], names['Span'] = names['Span'], names['Across']
            return labels, names
        with patch('independent_solid_edits.solid_names', side_effect=swapped):
            with self.assertRaisesRegex(ValueError, 'Ambiguous solid parameter assignments'):
                document(features, meta, saved_roots=saved['parameters'].keys(), **opts)
            _, pinned = document(features, meta, saved_graph=saved, **opts)
            self.assertEqual(pinned['parameter_links']['source_parameters'], solid_names(features, meta, pinned['parameter_links'])[1])

    def test_previous_heading_replay_with_and_without_cut_drivers(self):
        from independent_solid_edits import checked_changes, solid_names
        from independent_revision import revise_design
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        opts = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=True,
                    link_parameters=True, allow_independent=True)
        for stock_only in (False, True):
            rec = repeated_heading()
            change = {'D':7}
            if stock_only:
                for n in rec['nodes']:
                    n.update(parameter_refs={})
                    n.pop('direct_parameters', None)
                    n.pop('parameter_combinations', None)
                rec['nodes'][0].update(parameter_refs={'width':['Width']}, direct_parameters={'width':'Width'})
                rec['parameters'] = [dict(name='Width', value=124)]
                change = {'Width':126}
            features, meta = compile_design(rec)
            with patch('independent_solid_edits.solid_names', side_effect=lambda *args: solid_names(*args, previous=True)):
                _, info = document(features, meta, **opts)
                _, updated, provenance, _ = revise_design(rec, change, link_report=info['parameter_links'])
                after, _ = document(updated, provenance, **opts)
            saved = read(after)
            current, _ = document(features, meta, **opts)
            self.assertEqual(read(current)['parameters'] == saved['parameters'], stock_only)
            before, baseline = document(features, meta, saved_graph=saved, **opts)
            self.assertEqual(checked_changes(before, after, rec, baseline['parameter_links'], saved_graph=saved), change)

    def test_old_titled_document_replays_only_as_a_whole(self):
        from independent_solid_edits import checked_changes, solid_names
        from independent_revision import revise_design
        rec = combination_design()
        rec['nodes'][1]['label'] = 'pivot through bore (subtract)'
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        opts = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=True,
                    link_parameters=True, allow_independent=True)
        features, meta = compile_design(rec)
        _, links = self.write(rec)
        old = solid_names(features, meta, links, legacy=True)[1]
        saved = set(old.values())
        self.assertNotEqual(saved, set(links['source_parameters'].values()))
        before, info = document(features, meta, saved_roots=saved, **opts)
        _, updated, provenance, _ = revise_design(rec, {'D':7}, link_report=links)
        after, _ = document(updated, provenance, saved_roots=saved, **opts)
        self.assertEqual(checked_changes(before, after, rec, info['parameter_links']), {'D':7})
        mixed = saved - {old['D']} | {links['source_parameters']['D']}
        with self.assertRaisesRegex(ValueError, 'parameter names differ'):
            document(features, meta, saved_roots=mixed, **opts)

    def test_prefix_collision_preserves_formula_inputs_and_saved_edits(self):
        from independent_solid_edits import checked_changes
        from independent_revision import revise_design
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        options = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=True,
                       link_parameters=True, allow_independent=True)
        for width, depth in [('W', 'CS_W'), ('CS_length', 'LENGTH')]:
            rec = self.blank(width, depth)
            features, meta = compile_design(rec)
            for roots in (None, {width, depth}, {'CS_' + width, 'CS_' + depth}):
                with self.subTest(width=width, depth=depth, roots=roots):
                    before, info = document(features, meta, saved_roots=roots, **options)
                    links = info['parameter_links']
                    aliases = links['source_parameters']
                    expected = {width: 'blank - X span', depth: 'blank - Y span'}
                    if roots is not None:
                        expected = {k: k if width in roots and depth in roots else 'CS_' + k for k in expected}
                    self.assertEqual(aliases, expected)
                    graph = read(before)
                    self.assertEqual(set(graph['parameters']), set(aliases.values()))
                    for use in links['bindings']:
                        inputs = [graph['parameters'][aliases[t['name']]] for t in use.get('terms', [use])]
                        self.assertEqual(graph['formulas'][use['target']]['inputs'], inputs)
                    changes = {width: 112, depth: 57}
                    _, updated, provenance, _ = revise_design(rec, changes, link_report=links)
                    after, _ = document(updated, provenance, saved_roots=roots, **options)
                    self.assertEqual(checked_changes(before, after, rec, links), changes)
                    forged = dict(aliases, **{width: 'CS_#abcdef'})
                    with self.assertRaisesRegex(ValueError, 'parameter names differ'):
                        checked_changes(before, after, rec, dict(links, source_parameters=forged))

    def test_oversize_name_is_not_truncated(self):
        with self.assertRaisesRegex(ValueError, 'exceeds'):
            self.write(self.blank('长'*170, 'W'))

    def test_unit_only_captions_replay_as_one_complete_naming_generation(self):
        from independent_solid_edits import checked_changes, solid_names
        from independent_revision import revise_design
        rec = self.blank()
        rec['parameters'][0].update(label='mm', value=10, unit='cm', unit_scale=10)
        rec['parameters'][1].update(label='mm')
        features, meta = compile_design(rec)
        document = runpy.run_path(str(HERE.parents[1] / 'scripts' / 'experimental-catpart.py'))['_solid_document']
        opts = dict(positioned_pockets=False, pocket_origin=None, reference_skeleton=False,
                    link_parameters=True, allow_independent=True)
        _, info = document(features, meta, **opts)
        links = info['parameter_links']
        self.assertEqual(links['source_parameters'], {'LENGTH':'blank - X span', 'CS_WIDTH':'blank - Y span'})
        self.assertEqual(links['parameters_mm'], {'LENGTH':100, 'CS_WIDTH':60})
        _, updated, revised, _ = revise_design(rec, {'LENGTH':11}, link_report=links)
        with patch('independent_solid_edits.solid_names', side_effect=lambda *args: solid_names(*args, unit_labels=True)):
            old, _ = document(updated, revised, **opts)
        saved = read(old)
        self.assertEqual(set(saved['parameters']), {'blank - mm', 'blank - mm (2)'})
        before, baseline = document(features, meta, saved_graph=saved, **opts)
        self.assertEqual(checked_changes(before, old, rec, baseline['parameter_links'], saved_graph=saved), {'LENGTH':11})
        with self.assertRaisesRegex(ValueError, 'parameter names differ'):
            document(features, meta, saved_roots={'blank - X span','blank - mm (2)'}, **opts)

    def test_unit_caption_keeps_real_titles_and_excludes_unresolved_inputs(self):
        rec = self.blank()
        rec['parameters'][0]['label'] = '毫米'
        rec['parameters'][1]['label'] = '槽宽 (mm)'
        _, links = self.write(rec, references=False)
        self.assertEqual(links['source_parameters'], {'LENGTH':'blank - X span', 'CS_WIDTH':'blank - 槽宽 (mm)'})
        rec['nodes'][0]['untraced_parameters'] = ['LENGTH']
        _, partial = self.write(rec, references=False)
        self.assertEqual(partial['source_parameters'], {'CS_WIDTH':'blank - 槽宽 (mm)'})
        self.assertIn('LENGTH', partial['unavailable'])

    def test_unavailable_source_has_no_native_alias(self):
        rec = self.blank()
        rec['nodes'][0]['untraced_parameters'] = ['LENGTH','CS_WIDTH']
        graph, links = self.write(rec)
        self.assertEqual(links['source_parameters'], {})
        self.assertNotIn('history_features', links)
        self.assertEqual(graph['parameters'], {})
        self.assertEqual(set(links['unavailable']), {'LENGTH','CS_WIDTH'})


@unittest.skipUnless(CHECKOUT, 'set CATRE_CHECKOUT to the isolated generator')
class Design(unittest.TestCase):
    def test_clipped_profile_checks_source_paths_before_linking_radius(self):
        from test_independent_design import clipped_profile
        rec = clipped_profile()
        data, report = from_design(rec)
        self.assertEqual(set(read(data)['parameters']), {'X'})
        self.assertIn('unresolved source argument center.2', report['unavailable']['R'])
        self.assertEqual(report['linkage'], 'partial')
        # A proven start expression can be clipped without losing the radius.
        rec['nodes'][2]['parameter_affines'] = {'center.2':dict(parameter='R',scale=1,offset_mm=-4)}
        data, report = from_design(rec)
        self.assertEqual(set(read(data)['parameters']), {'X','R'})
        self.assertFalse(report['unavailable'])

    def test_round_stock_local_axis_and_equal_input_values(self):
        item = node('post', 'make_cylinder_rsolid', dict(radius=11, height=8, axis=[1,0,0],
                                                         bottom_face_center=[0,0,0]))
        item['frame'].update(x_axis=[0,0,1], y_axis=[1,0,0], z_axis=[0,1,0])
        item['label'] = 'Reference post'
        item['parameter_refs'] = {'height':['Shim', 'Head', 'Gap']}
        item['parameter_combinations'] = {'height': dict(terms=[
            dict(parameter='Shim', scale=2), dict(parameter='Head', scale=1),
            dict(parameter='Gap', scale=-0.5)], offset_mm=0.5)}
        rec = record(item)
        rec['parameters'] = [dict(name=n, value=3) for n in ('Head', 'Gap', 'Shim')]
        data, result = from_design(rec, datums=True)
        graph = read(data)
        self.assertEqual(result['combined_formula_count'], 2)
        self.assertEqual({graph['lengths'][n]['feature_kind'] for n in graph['formulas']}, {'Pad', 'GSMPoint'})
        for f in graph['formulas'].values():
            self.assertEqual(f['inputs'], [graph['parameters'][k] for k in ('Shim', 'Head', 'Gap')])
        self.assertEqual(reader.read(data).sets[0]['items'][1]['name'], 'Reference post high')

    def test_upper_floor_and_shared_coordinates(self):
        for reverse, origin in [(False, (-55, -54)), (True, None)]:
            with self.subTest(reverse=reverse):
                rec = combination_design(reverse)
                data, report = from_design(rec, datums=True, pocket_origin=origin)
                graph = read(data)
                self.assertEqual(report['parameters_mm'], dict(T=18, D=6, Shift=4, Span=54))
                self.assertEqual(report['unavailable'], {})
                self.assertEqual(report['skeleton_linkage'], 'complete')
                self.assertEqual(report['combined_formula_count'], 8)
                self.assertTrue(report['stored_values_verified'])
                self.assertFalse(report['joint_edits_verified'] or report['catia_verified'])
                combined = [b for b in report['bindings'] if 'terms' in b]
                self.assertEqual(len(combined), 8)
                for b in combined:
                    d = graph['lengths'][b['target']]
                    eq = graph['formulas'][b['target']]
                    if b['fields'] == ['start']:
                        self.assertEqual(d.get('limit', d['role']), 'Z' if b['datum'] else 'StartLimit')
                        sign = 1 if b['datum'] else -1
                        self.assertEqual(d['value_mm'], sign*12)
                        self.assertEqual(b['terms'], [dict(name='T', scale=sign), dict(name='D', scale=-sign)])
                    else:
                        self.assertEqual(b['fields'], ['x'])
                        front = b['feature_index'] == (2 if reverse else 1)
                        sign = -1 if front and origin is None and not b['datum'] else 1
                        self.assertEqual(b['terms'], [dict(name='Shift', scale=sign),
                                                      dict(name='Span', scale=sign*(-0.5 if front else 0.5))])
                        self.assertEqual(b['offset_mm'], 13 if b['datum'] else 68 if origin else 0)
                    self.assertEqual(eq['inputs'], [graph['parameters'][t['name']] for t in b['terms']])
                end = [b for b in report['bindings'] if b['fields'] == ['start','height']
                       and b['feature_index'] == (2 if reverse else 1)]
                self.assertEqual([(b['name'], b['scale'], b['offset_mm']) for b in end], [('T', 1, 0)]*2)
                signs = [l for l in report['semantic_limits'] if l['kind'] == 'sketch_offset']
                self.assertEqual(len(signs), 2)
                self.assertTrue(all(l['comparison'] == '>' and l['threshold_mm'] == 0 and len(l['terms']) == 2
                                    for l in signs))

    def test_shared_reach_retains_real_equations_without_claiming_full_linkage(self):
        rec = shared_reach(15)
        data, report = from_design(rec, datums=True)
        self.assertEqual(report['unavailable'], {})
        self.assertEqual(report['linkage'], 'partial')
        self.assertEqual(report['skeleton_linkage'], 'partial')
        self.assertEqual(report['semantic_limits'][0]['conditional_reach_parameters'], ['P'])
        graph = read(data)
        self.assertCountEqual([b['fields'] for b in report['bindings'] if not b['datum']],
                              [['start','height'], ['start','height'], ['x']])
        for b in report['bindings']:
            expected = 'P' if b['fields'] == ['x'] else 'T'
            self.assertEqual(graph['formulas'][b['target']]['inputs'], [graph['parameters'][expected]])
        self.assertEqual(set(graph['parameters']), {'P','T'})
        del rec['nodes'][0]['parameter_combinations']
        data, report = from_design(rec)
        self.assertEqual(set(report['unavailable']), {'P','T'})
        self.assertFalse(read(data)['parameters'])

    def test_reversed_blind_clearance_cancels_from_floor_and_depth(self):
        rec = combination_design(reverse=True)
        _, front, back, _ = rec['nodes']
        rec['parameters'].append(dict(name='C', value=4))
        front['params'].update(height=10, bottom_face_center=[-10,6,22])
        del front['direct_parameters']
        for path, driver in [('bottom_face_center.2', 'T'), ('height', 'D')]:
            front['parameter_refs'][path] = [driver, 'C']
            front['parameter_combinations'][path] = combination((driver,1), ('C',1))
        for lateral in (False, True):
            if lateral:
                back['parameter_refs']['bottom_face_center.1'] = ['C']
                back['parameter_affines'] = {'bottom_face_center.1':dict(parameter='C', scale=1, offset_mm=-24)}
            data, report = from_design(rec, datums=True)
            self.assertEqual(report['linkage'], 'partial')
            self.assertEqual(report['semantic_limits'][1]['conditional_reach_parameters'], ['C'])
            self.assertEqual(set(report['unavailable']), set() if lateral else {'C'})
            if not lateral:
                self.assertIn('conditional cutter reach', report['unavailable']['C'])
            graph = read(data)
            self.assertEqual(set(graph['parameters']), {p['name'] for p in rec['parameters']} - set(report['unavailable']))
            floor, = (b for b in report['bindings'] if not b['datum'] and b['fields'] == ['start'])
            self.assertEqual(floor['terms'], [dict(name='T', scale=-1), dict(name='D', scale=1)])
            self.assertEqual(graph['formulas'][floor['target']]['inputs'], [graph['parameters'][k] for k in ('T','D')])

    def test_unconfirmed_input_excludes_connected_drivers(self):
        rec = combination_design()
        rec['nodes'][0]['untraced_parameters'] = ['D']
        data, report = from_design(rec, datums=True)
        self.assertEqual(set(report['unavailable']), {'D', 'T'})
        self.assertEqual(set(read(data)['parameters']), {'Shift', 'Span'})
        self.assertEqual(report['linkage'], 'partial')
        rec = combination_design()
        del rec['nodes'][1]['parameter_combinations']
        data, report = from_design(rec)
        self.assertEqual(set(report['unavailable']), {'Shift', 'Span'})
        self.assertEqual(set(read(data)['parameters']), {'D', 'T'})

    def test_missing_driver_propagates_through_separate_dimensions(self):
        rec = combination_design()
        stock = rec['nodes'][0]
        stock['parameter_refs']['width'] = ['Span', 'T']
        stock['parameter_combinations'] = {'width': dict(
            terms=[dict(parameter='Span', scale=2), dict(parameter='T', scale=1)], offset_mm=-2)}
        stock['untraced_parameters'] = ['D']
        data, report = from_design(rec, datums=True)
        self.assertFalse(report['native_constraints'])
        self.assertEqual(set(report['unavailable']), {'D', 'T', 'Span', 'Shift'})
        self.assertFalse(read(data)['parameters'])

    def test_joint_edit_cancels_one_position_and_the_floor(self):
        rec = combination_design()
        before, _ = from_design(rec, datums=True, pocket_origin=(-55, -54))
        changes = dict(T=20, D=8, Shift=7, Span=60)
        for p in rec['parameters']:
            p['value'] = changes[p['name']]/p.get('unit_scale', 1)
        rec['nodes'][0]['params']['depth'] = 20
        rec['nodes'][1]['params'].update(height=8, bottom_face_center=[-10,6,20])
        rec['nodes'][2]['params']['bottom_face_center'][0] = 50
        after, report = from_design(rec, datums=True, pocket_origin=(-55, -54))
        changed = verify_edit(before, after, changes)
        self.assertCountEqual([(b['feature_index'], b['fields']) for b in report['bindings'] if b['target'] in changed],
                              [(0, ['start','height'])]*2 + [(1, ['start','height'])]*2 + [(2, ['x'])]*3)

    def test_reject_wrong_skeleton_plane_and_reversed_extrusion(self):
        features, meta = compile_design(combination_design())
        base = generate(features)[0]
        refs = skeleton(features, meta)
        items = refs['sets'][0]['items']
        items[3]['at'] = items[0]['id']
        with self.assertRaisesRegex(ValueError, 'expected'):
            attach_design(add_datums(base, refs)[0], features, meta)
        spec = reader.Features(reader.streams(base)['spec'])
        direction = next(r for r in spec.rows.values() if r.kind == 'Axis1')
        packet = direction.raw[0]
        self.assertEqual(base.count(packet), 1)
        at = packet.index(bytes.fromhex('e8d41c3781')) + 4
        reversed_axis = packet[:at] + b'\x82' + packet[at+1:]
        with self.assertRaises(ValueError):
            attach_design(base.replace(packet, reversed_axis), features, meta)

    def test_repeated_affines_and_history_order(self):
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                data, report = from_design(design(reverse), datums=True)
                graph = read(data)
                self.assertEqual(report['unavailable'], {})
                self.assertEqual(report['parameters_mm']['Gauge'], 17)
                self.assertEqual(report['skeleton_linkage'], 'partial')
                self.assertEqual(report['skeleton_parameters'], ['Gauge','Spacing'])
                self.assertEqual(report['linkage'], 'partial')
                through, = (l for l in report['semantic_limits'] if l['kind'] == 'through')
                self.assertEqual(through['conditional_reach_parameters'], ['Gauge'])
                self.assertTrue(any(l['kind']=='sketch_offset' for l in report['semantic_limits']))
                self.assertEqual(len(graph['formulas']), report['formula_count'])
                uses = report['bindings']
                self.assertEqual(sorted(b['feature_index'] for b in uses if b['name'] == 'Gauge' and not b['datum']),
                                 [0, 2 if reverse else 1])
                self.assertEqual([(b['scale'], b['offset_mm']) for b in uses if b['name'] == 'Size'],
                                 [(0.5, 0.5), (0.5, 0.5)])
                position = [b for b in uses if b['name'] == 'Spacing']
                self.assertEqual([(b['scale'], b['offset_mm']) for b in position if not b['datum']], [(1, 0), (1, 0)])
                self.assertCountEqual([(b['scale'], b['offset_mm']) for b in position if b['datum']],
                                      [(-1, 39), (-1, 39), (1, 39), (1, 39)])
                # Confirm the measured line direction independently of the reported field name.
                spec = reader.Features(reader.streams(data)['spec'])
                from catre.axis_constraints import direction
                from catre.lineage import records
                from catre.position import relationship
                from catre.sketch_dimension import bindings
                raw = reader.streams(data)['spec']
                rows, words = records(raw)
                for use in uses:
                    if use['name'] in ('Span', 'Across'):
                        owner, = spec.target(use['target']).parents
                        if graph['lengths'][use['target']]['role'] == 'Offset':
                            axis, point = relationship(rows[owner].data, words)['elts']
                            self.assertEqual(rows[point].kind, '2DPoint')
                            self.assertEqual(rows[axis].kind, '2DAxis_VDirection' if use['name'] == 'Span'
                                             else '2DAxis_HDirection')
                            self.assertEqual(use['scale'], .5)
                            continue
                        line, _, _ = bindings(rows[owner], words)
                        dx, dy = direction(raw, rows[line])
                        self.assertEqual((abs(dx), abs(dy)), (1, 0) if use['name'] == 'Span' else (0, 1))

    def test_whole_driver_exclusion_and_mismatched_history(self):
        rec = design()
        features, meta = compile_design(rec)
        base = generate(features)[0]
        other, other_meta = compile_design(design(True))
        with self.assertRaises(ValueError):
            attach_design(base, other, other_meta)
        blank = rec['nodes'][0]
        blank.update(parameter_refs=dict(blank['parameter_refs'], **{'bottom_face_center.0':['Spacing']}),
                     parameter_affines={'bottom_face_center.0':dict(parameter='Spacing', scale=1, offset_mm=23)})
        data, report = from_design(rec, datums=True)
        position, = [b for b in report['bindings'] if b['fields'] == ['x','width']]
        self.assertEqual(position['terms'], [dict(name='Spacing', scale=-1), dict(name='Span', scale=.5)])
        self.assertEqual(position['offset_mm'], 16)
        self.assertIn('Spacing', read(data)['parameters'])
        del blank['parameter_affines']
        data, report = from_design(rec, datums=True)
        self.assertIn('Spacing', report['unavailable'])
        self.assertNotIn('Spacing', read(data)['parameters'])
        self.assertIn('Size', report['parameters_mm'])

    def test_mirrored_reused_tool_and_reversed_top_cut(self):
        stock = node('plate','make_box_rsolid',dict(width=90,height=70,depth=15,bottom_face_center=[0,0,0]))
        cutter = node('tool','make_cylinder_rsolid',dict(radius=4,height=6,axis=[0,0,-1],
                                                        bottom_face_center=[18,8,15]))
        cutter.update(parameter_refs={'height':['Drop'], 'bottom_face_center.0':['X']},
                      direct_parameters={'height':'Drop', 'bottom_face_center.0':'X'})
        mirror = node('copy','make_mirror_rshape',dict(plane_normal=[1,0,0],plane_origin=[0,0,0]),'tool')
        rec = record(stock,cutter,mirror,node('cut','make_cut_rsolid',dict(tool_count=2),'plate','copy','tool'))
        rec['parameters'] = [dict(name='Drop',value=6),dict(name='X',value=18)]
        data, report = from_design(rec, datums=True)
        graph = read(data)
        self.assertFalse(report['unavailable'])
        depth = [b for b in report['bindings'] if b['name'] == 'Drop']
        self.assertCountEqual([(b['datum'], b['scale'], b['offset_mm']) for b in depth],
                              [(False, 1, -15), (True, -1, 15)]*2)
        self.assertEqual({graph['lengths'][b['target']]['limit'] for b in depth if not b['datum']}, {'StartLimit'})
        self.assertCountEqual([b['scale'] for b in report['bindings'] if b['name'] == 'X' and b['datum']],
                              [-1, -1, 1, 1])

    def test_absent_constraint_is_not_a_user_length(self):
        stock = node('round', 'make_cylinder_rsolid', dict(radius=8, height=6, axis=[0,0,1], bottom_face_center=[0,0,0]))
        stock.update(parameter_refs={'radius':['Outer']}, direct_parameters={'radius':'Outer'})
        rec = record(stock)
        rec['parameters'] = [dict(name='Outer', value=8)]
        features, meta = compile_design(rec)
        base = generate(features)[0]
        data, report = attach_design(base, features, meta)
        self.assertEqual(base, data)
        self.assertFalse(report['native_constraints'])
        self.assertIn('Outer', report['unavailable'])

    def test_native_hole_ignores_detached_limit_and_converts_radius(self):
        for height in (4.5, 20):
            blank = node('raw','make_box_rsolid',dict(width=80,height=50,depth=15,bottom_face_center=[0,0,0]))
            drill = node('drill','make_cylinder_rsolid',dict(radius=3.5,height=height,axis=[0,0,1],
                                                              bottom_face_center=[12,7,0]))
            drill.update(parameter_refs={'radius':['R'], 'height':['D']}, direct_parameters={'radius':'R','height':'D'})
            rec = record(blank, drill, node('cut','make_cut_rsolid',dict(tool_count=1),'raw','drill'))
            rec['parameters'] = [dict(name='R',value=3.5), dict(name='D',value=height)]
            data, report = from_design(rec, holes=True)
            graph = read(data)
            dims = [graph['lengths'][i] for i in graph['formulas']]
            diameter, = (d for d in dims if d['role'] == 'Diameter')
            self.assertEqual(diameter['value_mm'], 7)
            self.assertEqual('D' in report['unavailable'], height > 15)
            self.assertEqual([d['value_mm'] for d in dims if d['role'] == 'Depth'], [height] if height < 15 else [])


def pilot_targets(T, D, Span, Shift):
    """Independent analytic targets in world mm, including the trimmed cylinder intervals."""
    return dict(stock_bounds_mm=[-49,-48,0,75,30,T],
                cuts_mm=[dict(x=13+Shift-Span/2, y=6, radius=5, z=[T-D,T]),
                         dict(x=13+Shift+Span/2, y=-20, radius=3.5, z=[0,8])],
                volume_mm3=124*78*T - math.pi*(25*D + 3.5**2*8))


if __name__ == '__main__':
    if sys.argv[1:2] == ['--fixtures']:
        if not CHECKOUT:
            raise SystemExit('set CATRE_CHECKOUT to the isolated generator')
        out = Path(sys.argv[2])
        out.mkdir()
        for key, base, users, bindings, trials in candidates():
            data, graph = attach(base, users, bindings)
            path = out / f'{key}.CATPart'
            with path.open('xb') as file:
                file.write(data)
            print(json.dumps(dict(path=str(path), parameters_mm=users, formulas=len(graph['formulas']),
                                  trials=[dict(changes_mm=c, volume_mm3=v) for c, v in trials])))
    elif sys.argv[1:2] == ['--design-fixture']:
        if not CHECKOUT:
            raise SystemExit('set CATRE_CHECKOUT to the isolated generator')
        data, report = from_design(design(), datums=True)
        with Path(sys.argv[2]).open('xb') as file:
            file.write(data)
        print(json.dumps(report, allow_nan=False))
    elif sys.argv[1:2] == ['--multi-fixture']:
        if not CHECKOUT:
            raise SystemExit('set CATRE_CHECKOUT to the isolated generator')
        data, report = from_design(combination_design(), datums=True, pocket_origin=(-55, -54))
        roots = dict(T=18, D=6, Shift=4, Span=54)
        if report['parameters_mm'] != roots or report['linkage'] != 'complete' or report['skeleton_linkage'] != 'complete':
            raise ValueError('Incomplete pilot dependencies')
        changes = [dict(T=21), dict(D=8), dict(Shift=-3), dict(Span=62), dict(T=20, D=8, Shift=7, Span=60)]
        trials = [dict(changes_mm=c, **pilot_targets(**(roots | c))) for c in changes]
        out = Path(sys.argv[2])
        out.mkdir()
        with (out / 'pilot.CATPart').open('xb') as file:
            file.write(data)
        with (out / 'targets.json').open('x') as file:
            json.dump(dict(initial=pilot_targets(**roots), trials=trials, report=report), file, allow_nan=False, indent=2)
        print(json.dumps(dict(path=str(out), parameters_mm=roots, formulas=report['formula_count'], trials=trials)))
    elif sys.argv[1:2] == ['--verify']:
        _, _, before, after, edits = sys.argv
        print(verify_edit(Path(before).read_bytes(), Path(after).read_bytes(), json.loads(edits)))
    else:
        unittest.main()

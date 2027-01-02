"""Observed codes of V5 datum objects. Data only, no decisions.

All values were read from 62 local files that one V5-6R2023 SP4 installation saved, where they
never changed. Nothing here is compared with the release of a document. Other releases have not been
tried. Whatever depends on the document itself, such as catalog places, algorithm versions, geometry
level, length mark and stream header, is taken from the generated part instead.
"""

# family: (catalog, catalog date)
FAMILIES = {
    'mechanical': ('09dc64110000011e35dc47a100000001', '1a019960'),
    'literal': ('8086f01c00006ef135daebc0000b71b7', '3f142565'),
    'shape': ('809be8250000584b36fa40d80008119e', '13df2263')}
# kind: (family, type identifier)
TYPES = {
    'GSMTool': ('mechanical', '8089999b00006fef371f4b2200094c66'),
    'LENGTH': ('literal', '11ead4e400000f70452bc6f700000037'),
    'GSMPoint': ('shape', '809be8250000584b36fa40d9000122e8'),
    'GSMPointCoord': ('shape', '809be8250000584b36fa40d900012821'),
    'GSMLine': ('shape', '809be8250000584b36fa40d900013da8'),
    'GSMLinePtPt': ('shape', '809be8250000584b36fa40d9000141a5'),
    'GSMPlane': ('shape', '809be8250000584b36fa40d90001df59'),
    'GSMPlane3Points': ('shape', '809be8250000584b36fa40d90001e6af'),
    'GSMPlaneNormal': ('shape', '809be8250000584b36fa40d90001f722'),
    'GSMPlaneOffset': ('shape', '809be8250000584b36fa40d90001fab0')}

# Component identifiers with the version that is stored when a feature is created. The generated part
# has to name the version where None stands, and its own version comes first for the others too.
ALGORITHMS = {
    'a': ('297606cf4015604fa9381ae566dcbf6a', 1), 'b': ('29422759f4cb1b4fbe76af2c10df9084', None),
    'c': ('e6d657ee0666d5119f1900d0b7512311', None), 'd': ('0b26e6dd5de5d311a7870004ac5bfa4c', None),
    'e': ('1fa59e9a55182145ae5900ec418bb023', 19), 'f': ('49edd68d7cac63439e6af05d2a8eb83e', 5),
    'g': ('561c02f2c132f44e8c71d6906148d8df', 1), 'h': ('f8d98a9cf39200000280020a3a000000', 1),
    'i': ('af1ba59d206b00000280020a3a000000', 1), 'j': ('8b0496a6f87100000280020c30000000', 4),
    'k': ('e9f738e7accc554695ec2f8cec1f393a', 1), 'l': ('22ed1b665df8f047887c5f44e90e97e3', 1)}

# Unset fields of every datum: (name, code) or (name, code, value).
FEATURE = [
    ('FromExternalSpecification', 'd4cae9d41a0437'), ('Activity', 'd76be9d4170437'),
    ('NewActivity', 'd76de9d4080437'), ('Activity2', '802a160000e9d4080437', '82'),
    ('NewTMLayDownTolerance', '8001160000e9d4070437'),
    ('GSMApproximation', '81e9d4170437'), ('ConceptGlobalParams', '81e9d4170437'),
    ('ConceptLocalParams', '81e9d4170437'), ('PositioningAxis', '81e9d4170437')]
FEATURE_EXTRA = {
    'point': [], 'plane': [('Position', '81e9f4070437')],
    'line': [('LineFirstUpto', 'e4ade9d4170437'), ('LineSecondUpto', 'e4afe9d4170437')]}
VISIBLE = {'point': [('VPGlobal', '8eea84c4ff00'), ('FromArtToShape', '8382')],
           'line': [('VPGlobal', '8eea84c4ff00')], 'plane': [('VPGlobal', '8eea84c4ff00')]}
# method: parent kind, definition kind, creation mode, algorithms, lengths, input fields
METHODS = {
    'coordinates': ('GSMPoint', 'GSMPointCoord', 0, 'bcdeg', ('X', 'Y', 'Z'), ()),
    'ends': ('GSMLine', 'GSMLinePtPt', 0, 'bcdehijk', ('Start', 'End'), ('FirstPoint', 'SecondPoint')),
    'through': ('GSMPlane', 'GSMPlane3Points', 1, 'bcde', (), ('Element1', 'Element2', 'Element3')),
    'normal': ('GSMPlane', 'GSMPlaneNormal', 6, 'bcde', (), ('Curve', 'RefPoint')),
    'offset': ('GSMPlane', 'GSMPlaneOffset', 7, 'bcdel', ('Offset',), ('RefPlane',))}

# Longest dictionary text seen behind a single length byte. Texts from 52 bytes had the long form,
# which also opened in CATIA for generated names from 46 bytes.
SHORT_TEXT = 44

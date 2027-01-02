"""Resolve orthogonal XY dimensions for a single Hole on a centered XY Pad."""
from fractions import Fraction

from .scope import need


def solve(equations,values,pad):
    """Solve signed axis offsets and inward edge distances in exact decimal mm.

    Normals are axis aligned. Each independent coordinate supplies one pivot.
    Return the parameter references for the ordinary feature compiler.
    """
    half_x = Fraction(str(pad['width']))/2
    half_y = Fraction(str(pad['depth']))/2
    # Coordinate, reference position, sign of increasing distance.
    datum = {'vertical':('x',0,1), 'horizontal':('y',0,1),
             'left':('x',-half_x,1), 'right':('x',half_x,-1),
             'bottom':('y',-half_y,1), 'top':('y',half_y,-1)}
    need(type(equations) is list and len(equations)<=16,'expected XY dimensions')
    pivots = {}
    refs = set()
    redundant = []
    for row in equations:
        need(type(row) is dict and set(row)=={'from','distance'}
             and type(row['from']) is str and row['from'] in datum
             and type(row['distance']) is str and row['distance'] in values,
             'unknown datum or distance')
        key = row['distance']
        refs.add(key)
        axis,origin,sign = datum[row['from']]
        distance = Fraction(str(values[key]))
        if row['from'] not in ('vertical','horizontal'):
            need(distance>=0,'negative edge distance')
        position = origin+sign*distance
        if axis in pivots:
            need(pivots[axis]==position,'conflicting '+axis+' dimensions')
            redundant.append(axis)
        pivots[axis] = position
    free = sorted({'x','y'}-pivots.keys())
    if free:
        raise ValueError(f'position rank {len(pivots)} of 2, free '+','.join(free))
    if redundant:
        raise ValueError('redundant '+redundant[0]+' dimension')
    return {k:float(v) for k,v in pivots.items()},refs

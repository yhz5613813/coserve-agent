"""Small synthetic mounting files only. Publish complete files without replacing any path."""
from decimal import Decimal, InvalidOperation
from math import isfinite
import os
from tempfile import NamedTemporaryFile

MAX_BYTES = 1024*1024


def number(token):
    try:
        value = float(token)
        if not isfinite(value) or (value==0 and Decimal(token)!=0):
            raise ValueError('nonfinite or underflowed number')
        return value
    except InvalidOperation as exc:
        raise ValueError('invalid number') from exc


def load(path):
    if not path.is_file():
        raise ValueError('regular file required')
    with path.open('rb') as f:
        data = f.read(MAX_BYTES+1)
    if len(data)>MAX_BYTES:
        raise ValueError('outside synthetic mounting size budget')
    return data


def publish(path,raw):
    """Same-directory staging. A hard link is exclusive even if a second writer races."""
    if path.suffix.lower()!='.catpart':
        raise ValueError('expected .CATPart')
    temp = NamedTemporaryFile(dir=path.parent,prefix='.catre-',suffix='.tmp',delete=False)
    try:
        with temp:
            if temp.write(raw)!=len(raw):
                raise OSError('incomplete write')
            temp.flush()
            os.fsync(temp.fileno())
        os.link(temp.name,path)
    finally:
        os.unlink(temp.name)

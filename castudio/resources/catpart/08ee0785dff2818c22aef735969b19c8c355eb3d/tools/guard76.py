"""Shared offline checks for the four generated Pad → Hole layouts."""
from struct import unpack

from catre.body_modes import modes
from catre.product import Identity
from catre.r21_trial import dimensions
from catre.regenerate import synthesize
from catre.results import roster
from catre.scope import need,read_graph
from catre.spec_stream import parse
from tools import lineage70


def identity(regions,e):
    _,nonce,epoch,_ = unpack('<4I',bytes.fromhex(regions[2].name[1:]))
    return Identity(epoch,nonce,line_id=e.node(21,'2DLine').ident)


def single(raw,regions,e,stock,cut):
    """Check independent edges first. Exact replay covers opaque flags and literals."""
    pad = dimensions(e.s,parse(e.s))
    need([pad.width,pad.depth,pad.height]==list(stock),'Pad sketch and solid disagree')
    need(e.length(e.link(25,'EndLimit','Limit'),'Length','Length')['mm']==pad.height,
         'Pad limit')
    end = e.link(64,'EndLimit','SimpleLimit')
    need(e.fields(end)['Init']==(64,'ResultIN') and
         e.nodes[end].refs.get('Init')==e.node(26,'Solid').ident,'end limit predecessor')
    scopes = read_graph(regions[23].payload)[0]
    visible = [s for s in scopes.values() if s.flag]
    need([s.feature for s in visible]==[9,11,13,65] and
         regions[26].payload==roster([s.body for s in visible]),'visible Solid')
    need(modes(e.s)==regions[30].payload,'mode vectors')
    lineage70.trace(raw)
    plan = [dict(kind='Pad',**vars(pad)),cut]
    expected,_ = synthesize(plan,identity(regions,e))
    need(raw==expected,'unexpected single Hole encoding')

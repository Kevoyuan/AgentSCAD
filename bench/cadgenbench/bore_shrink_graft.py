"""Source-preserving shrink for a split analytic bore with one blended mouth.

Replace two half-cylinders, move the planar mouth's two inner trim arcs, and
attach a partial-shell annulus to the original blend edges. No other source
entity is rewritten. Read the resulting boundary and certify local material
independently; a global difference of nearly coincident shells is not evidence.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass
import hashlib
import math
from pathlib import Path
import tempfile

from build123d import GeomType, Plane, Solid, Vector, export_step
from build123d.topology.shape_core import SkipClean
from OCP.BRep import BRep_Builder
from hole_fill_graft import _axis_frame, _native_wire, _radius, _same_circle, _surface
from step_boundary import BoundaryProofError, _face_signature
from step_graft import (
    UnsupportedStepGraft, _attachment, _edge, _edge_geometry, _edges, _entities,
    _ENTITY, _kind, _REFERENCE_OR_STRING, _refs, _shell, _SENSE,
)

_EPS = 1e-7
_BUDGET = .001
_PADDING = .05


class GraftUnsupported(ValueError):
    """The source does not supply the exact two-mouth attachment topology."""


class GraftMismatch(ValueError):
    """The post-edit measurement contradicts the selected material change."""


class GraftInconclusive(ValueError):
    """The proof could not certify the changed shell."""


@dataclass(frozen=True)
class Preparation:
    source: Path
    source_sha256: str
    text: str
    bore: dict
    diameter: float
    tool: Solid
    box: tuple
    protected: Counter


def _require(ok, reason, error=GraftUnsupported):
    if not ok:
        raise error(reason)


def _sense(body):
    m = _SENSE.search(body)
    _require(m is not None, "STEP orientation is missing")
    return m[1]


def _reverse(body):
    return _SENSE.sub(lambda m: ",.F.)" if m[1] == "T" else ",.T.)", body)


def _axial(point, index, level):
    return abs(tuple(point)[index] - level) < _EPS


def _radial(point, index):
    return Vector(*(0 if j == index else n for j,n in enumerate(point)))


def _closed(shape):
    return shape.is_valid and len(shape.solids()) == len(shape.shells()) == 1


def _attachment_edges(table, faces, bore, i):
    owners = defaultdict(list)
    walls = []
    for face in faces:
        es = _edges(table, face)
        for o in es:
            owners[_edge(table,o)[0]].append((face,o))
        surf = _surface(table, face)
        if _kind(table[surf]) != "CYLINDRICAL_SURFACE":
            continue
        c,n = _axis_frame(table,surf)
        if (abs(_radius(table[surf])-bore["diameter"]/2) < _EPS
                and (_radial(c,i)-Vector(*bore["center"])).length < _EPS
                and abs(abs(tuple(n)[i])-1) < _EPS
                and _sense(table[face]) == "F"):
            axial = [tuple(p)[i] for o in es for p in _edge_geometry(table,o)[3:5]]
            if abs(min(axial)-bore["start"]) < _EPS and abs(max(axial)-bore["end"]) < _EPS:
                walls.append(face)
    _require(len(walls) == 2, "Two half-cylinder source walls required")
    bottom, top, seams = [], [], set()
    for f in walls:
        es = _edges(table,f)
        _require(len(es) == 4, "Expected two semicircles and two axial seams on each wall")
        ends = []
        for o in es:
            edge, _, _, p, q, typ, _, _ = _edge_geometry(table,o)
            neighbors = owners[edge]
            _require(len(neighbors)==2 and len({j for j,_ in neighbors})==2,
                     "Only manifold wall attachments are supported")
            other, oriented = next(j for j in neighbors if j[0]!=f)
            if other in walls:
                _require(typ=="LINE" and abs((q-p).length-(bore["end"]-bore["start"])) < _EPS,
                         "Half-cylinder seam is not axial and full length")
                seams.add(edge)
                continue
            surf = _surface(table,other)
            for k, station in enumerate((bore["start"], bore["end"])):
                if not (_axial(p,i,station) and _axial(q,i,station)):
                    continue
                ends.append(k)
                _require(typ=="CIRCLE" and abs((p-q).length-bore["diameter"]) < _EPS
                         and _same_circle(table,o,i,station,bore), "Mouth arc is not a measured semicircle")
                if k:
                    _require(_kind(table[surf])=="TOROIDAL_SURFACE",
                             "The positive mouth must attach to retained toroidal blends")
                    top.append((other,o))
                else:
                    _require(_kind(table[surf])=="PLANE", "The negative mouth must be planar")
                    c,n = _axis_frame(table,surf)
                    sign = 1 if _sense(table[other])=="T" else -1
                    _require(_axial(c,i,station) and abs(tuple(n)[i]*sign+1)<_EPS,
                             "The lower mouth must face outwards")
                    bottom.append((other,oriented))
        _require(sorted(ends)==[0,1], "A half-cylinder lacks an unambiguous end")
    _require(len(seams)==2 and len({j for j,_ in top})==2 and len({j for j,_ in bottom})==1,
             "Mouth rims did not bind to one lower host and two upper blends")
    host = bottom[0][0]
    hits = []
    for bound in _refs(table[host])[:-1]:
        loop, = _refs(table[bound])
        if set(_refs(table[loop])) == {j for _,j in bottom}:
            hits.append(bound)
    _require(len(hits)==1 and _kind(table[hits[0]])=="FACE_BOUND",
             "The lower rim must own one complete independently replaceable inner loop")
    return walls, [j for _,j in bottom], [j for _,j in top]


def _graft_text(data, tab, shell, faces, walls, bottom, top, bore, diameter, i):
    p = _radial(_edge_geometry(tab,top[0])[3], i)-Vector(*bore["center"])
    axis = Vector(*(int(j==i) for j in range(3)))
    center = Vector(*bore["center"])+axis*bore["start"]
    left, right = (Plane(origin=center,x_dir=d,z_dir=axis) for d in (p,-p))
    h, old, new = bore["end"]-bore["start"],bore["diameter"]/2,diameter/2
    bore_tool = Solid.make_cylinder(new,h,left)
    with SkipClean():
        halves = [Solid.make_cylinder(old,h,frame,angle=180).cut(bore_tool) for frame in (left,right)]
        ring = halves[0].fuse(halves[1])
    _require(_closed(ring), "Detached annular construction is invalid")
    with tempfile.TemporaryDirectory() as root:
        path = Path(root)/"annular-attachment.step"
        export_step(ring,path)
        incoming = _entities(path.read_text(encoding="ascii"))
    _, local = _shell(incoming)
    add, upper, lower = [], [], []
    def arc(o, radius, station):
        return _same_circle(incoming,o,i,station,dict(bore,diameter=2*radius))
    for f in local:
        body = incoming[_surface(incoming,f)]
        es = _edges(incoming,f)
        if _kind(body)=="PLANE" and all(_axial(x,i,bore["end"]) for o in es
                                        for x in _edge_geometry(incoming,o)[3:5]):
            match = [o for o in es if arc(o,old,bore["end"])]
            _require(len(match)==1, "Detached top shelf lacks one matching outer arc")
            add.append(f)
            upper.extend(match)
        if _kind(body)=="CYLINDRICAL_SURFACE" and abs(_radius(body)-new)<_EPS:
            match = [o for o in es if arc(o,new,bore["start"])]
            _require(len(match)==1, "Detached bore wall lacks one lower arc")
            add.append(f)
            lower.extend(match)
    _require(len(add)==4 and len(upper)==len(lower)==2,
             "Detached construction did not supply the two wall and two shoulder patches")
    binding, reversed_edges = _attachment(tab,top,incoming,upper)
    created = {}
    next_id = max(tab)
    def clone(key):
        nonlocal next_id
        if key in binding:
            return binding[key]
        body = incoming[key]
        if _kind(body)=="ORIENTED_EDGE" and _refs(body)[0] in reversed_edges:
            body = _reverse(body)
        body = _REFERENCE_OR_STRING.sub(
            lambda m: m[0] if m[1] is None else f"#{clone(int(m[1]))}",body)
        next_id += 1
        created[next_id] = body
        binding[key] = next_id
        return next_id
    inserted = [clone(f) for f in add]
    members = [f for f in faces if f not in walls] + inserted
    edits = {shell: "CLOSED_SHELL('',(" + ",".join(f"#{f}" for f in members) + "))"}
    def close(a,b):
        return ((a-center).normalized()-(b-center).normalized()).length < _EPS
    used = set()
    for o in bottom:
        edge,_,_,p,q,_,mid,_ = _edge_geometry(tab,o)
        options = []
        for oe in lower:
            g,_,_,a,b,_,m,_ = _edge_geometry(incoming,oe)
            if close(m,mid):
                if close(a,p) and close(b,q):
                    options.append((g,False))
                if close(a,q) and close(b,p):
                    options.append((g,True))
        _require(len(options)==1 and options[0][0] not in used,
                 "Could not uniquely bind the moved lower mouth edge")
        (new_edge, flip), = options
        used.add(new_edge)
        body = _REFERENCE_OR_STRING.sub(
            lambda m: f"#{clone(new_edge)}" if m[1] is not None and int(m[1])==edge else m[0],
            tab[o])
        edits[o] = _reverse(body) if flip else body
    def replace(m):
        key = int(m[1])
        return f"#{key} = {edits.pop(key)};" if key in edits else m[0]
    text = _ENTITY.sub(replace,data)
    _require(not edits, "Not all graft entities belonged to the original shell")
    end = text.rindex("ENDSEC;")
    return text[:end]+"".join(f"#{j} = {b};\n" for j,b in created.items())+text[end:]


def _protected_signature(shape, bore, box, shoulders):
    if not _closed(shape):
        raise GraftInconclusive("STEP readback is not a single valid closed shell")
    i = "XYZ".index(bore["axis"])
    bld = BRep_Builder()
    sig = Counter()
    wall_count=wall_area=host_count=shelf_count=0
    low,high = box
    for f in shape.faces():
        b = f.bounding_box()
        local = all(u < x <= y < v for u,x,y,v in zip(low,b.min,b.max,high))
        if f.geom_type==GeomType.CYLINDER and local:
            a = f.axis_of_rotation
            if (abs(f.radius-bore["diameter"]/2)<_EPS
                    and (_radial(a.position,i)-Vector(*bore["center"])).length < _EPS
                    and abs(abs(tuple(a.direction)[i])-1)<_EPS
                    and _axial(b.min,i,bore["start"]) and _axial(b.max,i,bore["end"])
                    and (f.position_at(.5,.5)-a.position).dot(f.normal_at())<0):
                wall_area+=f.area
                wall_count+=1
                continue
        omitted=[]
        if f.geom_type==GeomType.PLANE:
            if _axial(f.center(),i,bore["start"]) and abs(tuple(f.normal_at())[i]+1)<_EPS:
                omitted=[w for w in f.inner_wires() if _native_wire(w,bore,i,bore["start"])]
                host_count+=len(omitted)
            elif (shoulders and local and _axial(f.center(),i,bore["end"])
                  and abs(tuple(f.normal_at())[i]-1)<_EPS):
                # Any extra or displaced material on these entirely local faces
                # is still compared bidirectionally against the annulus below.
                shelf_count+=1
                continue
        sig[_face_signature(f,bld,exclude_wires=omitted)]+=1
    expected_area=math.pi*bore["diameter"]*(bore["end"]-bore["start"])
    if (wall_count!=2 or host_count!=1 or abs(wall_area-expected_area)>1e-5
            or shelf_count!=(2 if shoulders else 0) or not sig):
        raise GraftInconclusive("The two bounded walls and measured mouths were not all proven")
    return sig


def prepare(source, shape, bore, diameter, tube, expected_sha=None):
    if not (bore.get("kind")=="bore" and "facets" not in bore and
            0 < diameter < bore["diameter"] and
            bore["coverage"] > 1-_EPS):
        raise GraftUnsupported("Only shrink of a complete split analytic bore is supported")
    i = "XYZ".index(bore["axis"])
    raw = source.read_bytes()
    source_sha = hashlib.sha256(raw).hexdigest()
    if expected_sha is not None and expected_sha!=source_sha:
        raise GraftMismatch("Source changed during bore intent binding")
    _require(len(raw)<=16_000_000, "Source exceeds conservative STEP parser limit")
    try:
        text=raw.decode("ascii")
        tab=_entities(text)
        shell,faces=_shell(tab)
        _require(0<len(faces)<=4000, "Source exceeds conservative shell size")
        walls,bottom,top=_attachment_edges(tab,faces,bore,i)
        tool=tube(bore,bore["diameter"]).cut(tube(bore,diameter))
        b=tool.bounding_box()
        box=(tuple(u-_PADDING for u in b.min),tuple(u+_PADDING for u in b.max))
        protected=_protected_signature(shape,bore,box,False)
        output=_graft_text(text,tab,shell,faces,walls,bottom,top,bore,diameter,i)
    except GraftUnsupported:
        raise
    except (BoundaryProofError, UnsupportedStepGraft, GraftInconclusive, KeyError, TypeError,
            ValueError, UnicodeError, IndexError, RuntimeError) as exc:
        raise GraftUnsupported("Could not establish the analytic shrink graft preconditions") from exc
    return Preparation(source,source_sha,output,bore,diameter,tool,box,protected)


def write(prep, output):
    if hashlib.sha256(prep.source.read_bytes()).hexdigest()!=prep.source_sha256:
        raise GraftMismatch("Source changed after shrink graft binding")
    output.write_bytes(prep.text.encode("ascii"))


def verify(prep, source, after, *, boolean, cut, mass, mark):
    mark("shrink_protected_trim")
    try:
        after_signature = _protected_signature(after,dict(prep.bore,diameter=prep.diameter),
                                               prep.box,True)
    except BoundaryProofError as exc:
        raise GraftInconclusive("Readback trim could not be walked exactly") from exc
    if after_signature!=prep.protected:
        raise GraftMismatch("Shrink graft changed a protected oriented trim")
    # Same oriented boundary outside a box implies the material winding count
    # there is unchanged. The only omitted face trim is bounded by the largest
    # original aperture, contained in the box. Prove what changed inside it.
    mark("shrink_local_two_way_material")
    low, high = prep.box
    box = Solid.make_box(*(v-u for u,v in zip(low,high)),Plane(origin=low))
    a,b = (boolean(shape,box,"common") for shape in (source,after))
    plus,minus = cut(b,a),cut(a,b)
    add, remove, intended = mass(plus),mass(minus),mass(prep.tool)
    outside = mass(cut(plus,prep.tool))
    missing = mass(cut(prep.tool,plus))
    prior = mass(boolean(a,prep.tool,"common"))
    signed_error = abs(mass(b)-mass(a)-(add-remove))
    difference_error = abs(add-intended-(outside-missing))
    error = outside+missing+prior+remove+signed_error+difference_error
    if not math.isfinite(error) or signed_error+difference_error > _BUDGET:
        raise GraftInconclusive("Local material mass identities did not close")
    if min(intended,add) <= _BUDGET or error > _BUDGET:
        raise GraftMismatch("Shrink graft failed the directed 0.001 mm³ material proof budget")
    return dict(addedMm3=add,removedMm3=remove,outsideMm3=outside,missingMm3=missing,
                sourceOccupancyMm3=prior,expectedMm3=intended,signedErrorMm3=signed_error,
                differenceErrorMm3=difference_error,evidenceErrorMm3=error,
                protectedTrimmedFaces=sum(prep.protected.values()),boxMm=prep.box,
                sourceSha256=prep.source_sha256)

"""Conservative separation of bounded native swept regions on ordinary solids."""
from dataclasses import dataclass
from functools import cached_property
import math
from typing import Callable

MIN_CLEARANCE_MM = 1e-4


@dataclass
class Region:
    bounds: list
    build: Callable
    label: str

    @cached_property
    def solid(self):
        return self.build()


def bore_region(feature, mutation):
    from edit import tube
    axis = "XYZ".index(feature["axis"])
    diameter = max(feature["diameter"], mutation.get("targetDiameterMm", 0))
    radius = diameter / 2
    bounds = [(feature["start"], feature["end"]) if i == axis else (v-radius, v+radius)
              for i, v in enumerate(feature["center"])]
    return Region(bounds, lambda: tube(feature, diameter), "bore-cylinder")


def slot_region(feature, length=None, width=None, *, bounds=None):
    from typed_slot_selector import swept_slot_collar
    length = feature["lengthMm"] if length is None else length
    width = feature["widthMm"] if width is None else width
    def build():
        return swept_slot_collar(feature, length, width)
    if bounds is None:
        solid = build()
        bb = solid.bounding_box()
        return Region(list(zip(bb.min, bb.max)), lambda: solid, "slot-collar")
    return Region(bounds, build, "slot-collar")


def plane_region(shape, feature, mutation):
    from typed_plane_selector import affected_bounds
    from edit import planar_face_sweep
    def build():
        return planar_face_sweep(shape, feature["axis"], feature["direction"],
                                 feature["centerMm"], feature["areaMm2"], mutation["distanceMm"])[0]
    return Region(affected_bounds(feature, mutation), build, "planar-sweep")


def disjoint(a, b, evidence):
    """Fast proof by bounds, otherwise require native clearance *and* empty common.

    A failed or inconclusive kernel operation never certifies separation.
    Containment, tangency, and distances within the existing clearance gate
    remain rejected, including when a volume-only test would return zero.
    """
    if any(hi + MIN_CLEARANCE_MM < lo2 or hi2 + MIN_CLEARANCE_MM < lo
           for (lo, hi), (lo2, hi2) in zip(a.bounds, b.bounds)):
        return True
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from edit import material_mass, strict_material_boolean
    try:
        left, right = a.solid, b.solid
        if any(not s.is_valid or len(s.solids()) != 1 for s in (left, right)):
            return False
        distance = BRepExtrema_DistShapeShape(left.wrapped, right.wrapped)
        if not distance.IsDone() or not distance.NbSolution() or distance.InnerSolution():
            return False
        gap = distance.Value()
        if not math.isfinite(gap) or gap <= MIN_CLEARANCE_MM:
            return False
        common = strict_material_boolean(left, right, "common")
        overlap = material_mass(common)
        if common.solids() or overlap != 0:
            return False
        evidence.append({"regions":[a.label,b.label],"distanceMm":gap,
                         "intersectionVolumeMm3":overlap,"basis":"native-distance-and-empty-common"})
        return True
    except (ValueError, RuntimeError, TypeError, AttributeError):
        return False

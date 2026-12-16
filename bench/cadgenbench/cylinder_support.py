"""Measure analytic support only; the trimmed face still owns all boundaries."""
import math

from build123d import Axis, Face
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Cylinder


class CylinderEvidenceError(ValueError):
    """Do not resolve selection against an incomplete cylinder inventory."""


def cylinder_support(face: Face) -> tuple[Axis, float]:
    """Recover the located support even for Geom_RectangularTrimmedSurface.

    build123d can report CYLINDER but return None for BOTH axis and radius.
    Read them together from OCCT; never fit a cylinder or discard an unknown
    wall, since this can make another candidate look unique.
    """
    try:
        surface = BRepAdaptor_Surface(face.wrapped)
        if surface.GetType() != GeomAbs_Cylinder:
            raise ValueError("not an analytic cylinder")
        cylinder = surface.Cylinder()
        axis, radius = Axis(cylinder.Axis()), cylinder.Radius()
        if (not all(math.isfinite(x) for x in (*axis.position, *axis.direction, radius))
                or radius <= 0 or not math.isclose(axis.direction.length, 1.0)):
            raise ValueError("invalid axis or radius")
    except Exception as exc:
        raise CylinderEvidenceError(
            "CYLINDER_SUPPORT_UNVERIFIED: cannot establish native cylinder axis and radius"
        ) from exc
    return axis, radius

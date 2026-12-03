"""build123d B-Rep CAD publishing, STEP/BREP I/O, revision restore, and control recipe helpers.

Work in millimetres with Z up. Publishes self-contained ASCII `#usda 1.0` previews alongside
exact B-Rep `.step` and per-part `.brep` originals in immutable revision directories.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any, Callable

import numpy as np

_HERE = Path(__file__).resolve().parent
_robot_usd = runpy.run_path(str(_HERE / 'robot_usd.py'))
_evidence = runpy.run_path(str(_HERE / 'recipe_evidence.py'))
_validator = runpy.run_path(str(_HERE / 'validate.py'))

write_robot_usd = _robot_usd['write_robot_usd']
read_robot = _robot_usd['read_robot']
validate_usda_text = _robot_usd['validate_usda_text']
require_separate_moving_parts = _robot_usd['require_separate_moving_parts']
make_valid_identifier = _robot_usd['make_valid_identifier']
_normalize_color = _robot_usd['_normalize_color']
published_features = _evidence['published_features']
weld_mesh = _validator['weld_mesh']
analyze_part_print_orientation = _validator['analyze_part_print_orientation']

_FACE_COLORS_ATTR = '_rumi_face_colors'
_REGION_PAINTERS_ATTR = '_rumi_region_painters'

CHECKS_TIMEOUT_SECONDS = 60
CHECKS_NOTE = 'Bullet mechanics were not run; call validation_mechanics when the design is ready.'
MAX_TRIANGLES = 200000
USD_MIN_BYTES = 10
USD_MAX_BYTES = 64 * 1024 * 1024
_DEFLECTION_STEPS = (0.05, 0.1, 0.2, 0.4, 0.8, 1.5)


def _unavailable(message: str) -> dict[str, Any]:
    return {'status': 'unavailable', 'message': str(message)[:400]}


def _unwrap_shape(shape: Any) -> Any:
    return shape.wrapped if hasattr(shape, 'wrapped') else shape


def _extract_color(shape: Any) -> tuple[float, float, float, float] | None:
    return _normalize_color(getattr(shape, 'color', None))


def _resolve_face_color(
    raw_face: Any,
    face_bindings: list[tuple[Any, tuple[float, float, float, float]]],
    fallback: tuple[float, float, float, float] | None,
) -> tuple[float, float, float, float] | None:
    """Resolve the color for one TopoDS_Face (last matching binding wins; IsSame before IsPartner)."""
    for target, rgba in reversed(face_bindings):
        if raw_face.IsSame(target):
            return rgba
    for target, rgba in reversed(face_bindings):
        if raw_face.IsPartner(target):
            return rgba
    return fallback


def paint_faces(part: Any, faces: Any, color: Any) -> Any:
    """Assign a surface color to specific B-Rep faces on `part`.

    Args:
        part: A `build123d` `Shape`/`Part`/`Solid`.
        faces: A single `Face`, an iterable of `Face` objects, or a predicate `fn(face) -> bool`.
        color: RGB/RGBA tuple in 0..1, `build123d.Color`, or hex string (`'#rrggbb'` / `'#rrggbbaa'`).

    Returns:
        `part` (for chaining).
    """
    import build123d as bd

    rgba = _normalize_color(color)
    if rgba is None:
        raise ValueError('paint_faces requires a non-None color')
    bd_shape = part if isinstance(part, bd.Shape) else bd.Shape(part)
    if callable(faces):
        selected = [f for f in bd_shape.faces() if faces(f)]
    elif isinstance(faces, bd.Face) or type(faces).__name__ == 'TopoDS_Face':
        selected = [faces]
    else:
        selected = list(faces)

    bindings = list(getattr(part, _FACE_COLORS_ATTR, ()))
    for face in selected:
        raw = face.wrapped if hasattr(face, 'wrapped') else face
        bindings.append((raw, rgba))
    setattr(part, _FACE_COLORS_ATTR, bindings)
    return part


def paint_regions(part: Any, painter: Callable[[np.ndarray, np.ndarray], Any]) -> Any:
    """Attach a per-triangle color callback `painter(centroids_mm, normals)` to `part`.

    `centroids_mm` and `normals` are `(T, 3)` float64 arrays in model-local millimetres (Z-up).
    Return either an `(T, 3)`/`(T, 4)` float array in `0..1` (rows containing `NaN` keep their
    existing color) or a length-`T` sequence of colors/`None`.
    """
    if not callable(painter):
        raise TypeError('paint_regions requires a callable painter(centroids_mm, normals)')
    painters = list(getattr(part, _REGION_PAINTERS_ATTR, ()))
    painters.append(painter)
    setattr(part, _REGION_PAINTERS_ATTR, painters)
    return part


def _tool_to_ocp_shape(tool: Any, center_mm: np.ndarray, span_mm: float) -> Any:
    """Convert a Plane, Face, Shell, Solid, or TopoDS_Shape into a splitting tool shape."""
    import build123d as bd
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
    from OCP.gp import gp_Dir, gp_Pln, gp_Pnt

    if isinstance(tool, bd.Plane):
        orig = np.array([tool.origin.X, tool.origin.Y, tool.origin.Z], dtype=np.float64)
        z_dir = np.array([tool.z_dir.X, tool.z_dir.Y, tool.z_dir.Z], dtype=np.float64)
        z_norm = float(np.linalg.norm(z_dir))
        if z_norm < 1e-12:
            raise ValueError('split_faces: plane normal must be nonzero')
        z_dir = z_dir / z_norm
        # Project solid center onto the plane so the bounded tool face spans the entire part.
        proj = center_mm - float(np.dot(center_mm - orig, z_dir)) * z_dir
        pln = gp_Pln(gp_Pnt(float(proj[0]), float(proj[1]), float(proj[2])), gp_Dir(float(z_dir[0]), float(z_dir[1]), float(z_dir[2])))
        return BRepBuilderAPI_MakeFace(pln, -span_mm, span_mm, -span_mm, span_mm).Face()
    if hasattr(tool, 'wrapped'):
        return tool.wrapped
    if type(tool).__name__.startswith('TopoDS_'):
        return tool
    raise TypeError(f'split_faces tool must be a Plane or Shape, got {type(tool).__name__}')


def split_faces(part: Any, *tools: Any) -> Any:
    """Split the boundary B-Rep faces of a single closed solid along planes or faces.

    Preserves the part as one valid closed `Solid` with identical volume so `paint_faces`
    can assign crisp multi-color regions without diagonal triangle jaggies.
    """
    import build123d as bd
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Splitter
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeSolid, BRepBuilderAPI_Sewing
    from OCP.BRepCheck import BRepCheck_Analyzer, BRepCheck_NoError, BRepCheck_Shell
    from OCP.BRepLib import BRepLib
    from OCP.collections import List_TopoDS_Shape
    from OCP.ShapeFix import ShapeFix_Solid
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SHELL
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    if not tools:
        return part
    bd_shape = part if isinstance(part, bd.Shape) else bd.Shape(part)
    solids = bd_shape.solids()
    if len(solids) != 1:
        raise ValueError(f'split_faces requires a single closed solid (got {len(solids)})')
    orig_vol = float(bd_shape.volume)
    bbox = bd_shape.bounding_box()
    center_mm = np.array([
        0.5 * (bbox.min.X + bbox.max.X),
        0.5 * (bbox.min.Y + bbox.max.Y),
        0.5 * (bbox.min.Z + bbox.max.Z),
    ], dtype=np.float64)
    diag = math.sqrt(
        (bbox.max.X - bbox.min.X) ** 2
        + (bbox.max.Y - bbox.min.Y) ** 2
        + (bbox.max.Z - bbox.min.Z) ** 2
    )
    span_mm = max(100.0, diag * 2.0)

    ocp_tools = List_TopoDS_Shape()
    for tool in tools:
        ocp_tools.Append(_tool_to_ocp_shape(tool, center_mm, span_mm))

    sewn_shells: list[Any] = []
    shell_exp = TopExp_Explorer(solids[0].wrapped, TopAbs_SHELL)
    while shell_exp.More():
        shell = shell_exp.Current()
        args = List_TopoDS_Shape()
        args.Append(shell)
        splitter = BRepAlgoAPI_Splitter()
        splitter.SetArguments(args)
        splitter.SetTools(ocp_tools)
        splitter.Build()
        if not splitter.IsDone():
            raise ValueError('split_faces: OpenCASCADE face split failed')
        sew = BRepBuilderAPI_Sewing(1e-6)
        fexp = TopExp_Explorer(splitter.Shape(), TopAbs_FACE)
        while fexp.More():
            sew.Add(fexp.Current())
            fexp.Next()
        sew.Perform()
        sewed = sew.SewedShape()
        if sewed.ShapeType() == TopAbs_SHELL:
            candidate_shell = TopoDS.Shell(sewed)
        else:
            inner_exp = TopExp_Explorer(sewed, TopAbs_SHELL)
            if not inner_exp.More():
                raise ValueError('split_faces: sewing split faces did not produce a closed shell')
            candidate_shell = TopoDS.Shell(inner_exp.Current())
        if BRepCheck_Shell(candidate_shell).Closed() != BRepCheck_NoError:
            raise ValueError('split_faces: split shell is not watertight')
        candidate_shell.Closed(True)
        sewn_shells.append(candidate_shell)
        shell_exp.Next()

    if not sewn_shells:
        raise ValueError('split_faces: solid has no boundary shells')
    mk_solid = BRepBuilderAPI_MakeSolid(sewn_shells[0])
    for extra_shell in sewn_shells[1:]:
        mk_solid.Add(extra_shell)
    solid = mk_solid.Solid()
    fixer = ShapeFix_Solid(solid)
    fixer.Perform()
    solid = TopoDS.Solid(fixer.Solid())
    BRepLib.OrientClosedSolid_s(solid)
    if not BRepCheck_Analyzer(solid).IsValid():
        raise ValueError('split_faces: resulting solid failed BRepCheck validation')
    result = bd.Part() + bd.Solid(solid)
    if abs(float(result.volume) - orig_vol) > max(1e-2, abs(orig_vol) * 1e-3):
        raise ValueError(f'split_faces: solid volume changed ({orig_vol:.3f} -> {result.volume:.3f} mm^3)')
    if getattr(part, 'label', None):
        result.label = part.label
    color = _extract_color(part)
    if color is not None:
        result.color = bd.Color(*color)
    if hasattr(part, '_rumi_features'):
        setattr(result, '_rumi_features', list(getattr(part, '_rumi_features')))
    if hasattr(part, _REGION_PAINTERS_ATTR):
        setattr(result, _REGION_PAINTERS_ATTR, list(getattr(part, _REGION_PAINTERS_ATTR)))
    return result


def _apply_region_painters(
    pts_mm: np.ndarray,
    tris: np.ndarray,
    tri_colors: list[tuple[float, float, float, float] | None],
    painters: list[Callable[[np.ndarray, np.ndarray], Any]],
) -> None:
    """Evaluate attached per-triangle region painters on welded (centroids_mm, normals)."""
    if not painters or len(tris) == 0:
        return
    p0 = pts_mm[tris[:, 0]]
    p1 = pts_mm[tris[:, 1]]
    p2 = pts_mm[tris[:, 2]]
    centroids = (p0 + p1 + p2) / 3.0
    raw_normals = np.cross(p1 - p0, p2 - p0)
    lengths = np.linalg.norm(raw_normals, axis=1)
    safe = np.where(lengths > 1e-18, lengths, 1.0)
    normals = raw_normals / safe[:, None]
    normals[lengths <= 1e-18] = np.array([0.0, 0.0, 1.0])

    n_tris = len(tris)
    for painter in painters:
        painted = painter(centroids, normals)
        if painted is None:
            continue
        if isinstance(painted, np.ndarray):
            if painted.ndim != 2 or painted.shape[0] != n_tris or painted.shape[1] not in (3, 4):
                raise ValueError(f'Region painter array must have shape ({n_tris}, 3 or 4), got {painted.shape}')
            arr = painted.astype(np.float64, copy=False)
            finite_mask = np.isfinite(arr).all(axis=1)
            for idx in np.flatnonzero(finite_mask):
                row = arr[idx]
                r = max(0.0, min(1.0, float(row[0])))
                g = max(0.0, min(1.0, float(row[1])))
                b = max(0.0, min(1.0, float(row[2])))
                a = max(0.0, min(1.0, float(row[3]))) if arr.shape[1] == 4 else 1.0
                tri_colors[int(idx)] = (r, g, b, a)
        else:
            seq = list(painted)
            if len(seq) != n_tris:
                raise ValueError(f'Region painter sequence length ({len(seq)}) must match triangles ({n_tris})')
            for idx, entry in enumerate(seq):
                if entry is not None:
                    tri_colors[idx] = _normalize_color(entry)


def _serialize_face_colors(shape: Any) -> list[list[Any]] | None:
    """Serialize non-base per-face colors by B-Rep face index for assembly.json."""
    import build123d as bd

    bindings = list(getattr(shape, _FACE_COLORS_ATTR, ()))
    if not bindings:
        return None
    bd_shape = shape if isinstance(shape, bd.Shape) else bd.Shape(shape)
    out: list[list[Any]] = []
    for idx, face in enumerate(bd_shape.faces()):
        rgba = _resolve_face_color(face.wrapped, bindings, None)
        if rgba is not None:
            out.append([idx, list(rgba)])
    return out if out else None


def _normalize_parts(parts: Any) -> list[tuple[str, str, Any]]:
    """Normalize input parts into [(raw_label, usd_id, shape), ...] with unique USD IDs."""
    items: list[tuple[str, Any]] = []
    if isinstance(parts, dict):
        items = [(str(k), v) for k, v in parts.items()]
    elif hasattr(parts, 'wrapped') or type(parts).__name__.startswith('TopoDS_'):
        label = getattr(parts, 'label', '') or 'Model'
        items = [(label, parts)]
    else:
        raw_list = list(parts)
        for idx, part in enumerate(raw_list):
            label = getattr(part, 'label', '')
            if not label:
                if len(raw_list) == 1:
                    label = 'Model'
                else:
                    raise ValueError(f'Part at index {idx} must have a non-empty .label')
            items.append((label, part))

    if not items:
        raise ValueError('No visible B-Rep parts to publish')

    result: list[tuple[str, str, Any]] = []
    seen_ids: set[str] = set()
    for raw_label, shape in items:
        if not (hasattr(shape, 'wrapped') or type(shape).__name__.startswith('TopoDS_')):
            raise TypeError(f'Part {raw_label!r} must be a build123d Shape/Part/Solid/Compound')
        usd_id = make_valid_identifier(raw_label)
        if usd_id in seen_ids:
            raise ValueError(f'Duplicate part identifier after USD sanitization: {usd_id}')
        seen_ids.add(usd_id)
        result.append((raw_label, usd_id, shape))
    return result


def _clean_float(value: float, decimals: int = 4) -> float:
    rounded = round(float(value), decimals)
    return 0.0 if rounded == 0.0 else rounded


def _describe_brep_faces(
    raw_faces: list[Any],
    kept_brep_ids: list[int],
    welded_pts: np.ndarray,
    welded_tris: np.ndarray,
) -> list[dict[str, Any]]:
    """Summarize each tessellated OpenCASCADE B-Rep face with triangle ranges and analytic metadata."""
    if not kept_brep_ids or len(welded_tris) == 0:
        return []
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import (
        GeomAbs_Cone,
        GeomAbs_Cylinder,
        GeomAbs_Plane,
        GeomAbs_Sphere,
        GeomAbs_Torus,
    )

    kind_map = {
        GeomAbs_Plane: 'plane',
        GeomAbs_Cylinder: 'cylinder',
        GeomAbs_Cone: 'cone',
        GeomAbs_Sphere: 'sphere',
        GeomAbs_Torus: 'torus',
    }

    p0 = welded_pts[welded_tris[:, 0]]
    p1 = welded_pts[welded_tris[:, 1]]
    p2 = welded_pts[welded_tris[:, 2]]
    cross = np.cross(p1 - p0, p2 - p0)
    tri_areas = 0.5 * np.linalg.norm(cross, axis=1)
    tri_centroids = (p0 + p1 + p2) / 3.0

    # Triangles are emitted per B-Rep face in ascending face index order.
    runs: list[tuple[int, int, int]] = []
    start = 0
    current = kept_brep_ids[0]
    for idx in range(1, len(kept_brep_ids)):
        fid = kept_brep_ids[idx]
        if fid != current:
            runs.append((current, start, idx))
            current = fid
            start = idx
    runs.append((current, start, len(kept_brep_ids)))

    result: list[dict[str, Any]] = []
    for fid, tri_start, tri_end in runs:
        face = raw_faces[fid]
        surf = BRepAdaptor_Surface(face.wrapped, True)
        surf_type = surf.GetType()
        kind = kind_map.get(surf_type, 'freeform')

        seg_areas = tri_areas[tri_start:tri_end]
        total_tri_area = float(seg_areas.sum())
        try:
            exact_area = float(face.area)
            area = exact_area if math.isfinite(exact_area) and exact_area > 0.0 else total_tri_area
        except Exception:
            area = total_tri_area

        if total_tri_area > 1e-12:
            centroid = (tri_centroids[tri_start:tri_end] * seg_areas[:, None]).sum(axis=0) / total_tri_area
        else:
            centroid = tri_centroids[tri_start:tri_end].mean(axis=0)

        normal_vec: np.ndarray | None = None
        if kind == 'plane':
            try:
                n = face.normal_at()
                candidate = np.array([float(n.X), float(n.Y), float(n.Z)], dtype=np.float64)
                norm = float(np.linalg.norm(candidate))
                if math.isfinite(norm) and norm > 1e-9:
                    normal_vec = candidate / norm
            except Exception:
                normal_vec = None
        if normal_vec is None:
            summed = cross[tri_start:tri_end].sum(axis=0)
            norm = float(np.linalg.norm(summed))
            if math.isfinite(norm) and norm > 1e-12:
                normal_vec = summed / norm
            else:
                try:
                    n = face.normal_at()
                    candidate = np.array([float(n.X), float(n.Y), float(n.Z)], dtype=np.float64)
                    c_norm = float(np.linalg.norm(candidate))
                    normal_vec = candidate / c_norm if math.isfinite(c_norm) and c_norm > 1e-9 else np.array([0.0, 0.0, 1.0])
                except Exception:
                    normal_vec = np.array([0.0, 0.0, 1.0])

        entry: dict[str, Any] = {
            'id': int(fid),
            'range': [int(tri_start), int(tri_end)],
            'kind': kind,
            'areaMm2': _clean_float(max(area, 1e-6), 3),
            'centerMm': [_clean_float(centroid[0]), _clean_float(centroid[1]), _clean_float(centroid[2])],
            'normal': [_clean_float(normal_vec[0], 5), _clean_float(normal_vec[1], 5), _clean_float(normal_vec[2], 5)],
        }
        try:
            if surf_type == GeomAbs_Cylinder:
                radius = float(surf.Cylinder().Radius())
                if math.isfinite(radius) and radius > 0.0:
                    entry['radiusMm'] = _clean_float(radius, 3)
            elif surf_type == GeomAbs_Sphere:
                radius = float(surf.Sphere().Radius())
                if math.isfinite(radius) and radius > 0.0:
                    entry['radiusMm'] = _clean_float(radius, 3)
            elif surf_type == GeomAbs_Torus:
                radius = float(surf.Torus().MajorRadius())
                if math.isfinite(radius) and radius > 0.0:
                    entry['radiusMm'] = _clean_float(radius, 3)
        except Exception:
            pass
        result.append(entry)
    return result


def _tessellate_shape_with_topology(
    shape: Any,
    deflection: float = 0.05,
    angular_deflection: float = 0.25,
) -> tuple[
    np.ndarray,
    np.ndarray,
    list[tuple[float, float, float, float] | None] | None,
    list[dict[str, Any]],
]:
    """Tessellate a build123d/OCP shape in mm, preserving per-triangle colors and B-Rep face ranges."""
    import build123d as bd
    from OCP.BRep import BRep_Tool
    from OCP.TopAbs import TopAbs_Orientation
    from OCP.TopLoc import TopLoc_Location

    bd_shape = shape if isinstance(shape, bd.Shape) else bd.Shape(shape)
    if bd_shape.wrapped is None:
        raise ValueError('Cannot tessellate an empty shape')

    base_color = _extract_color(shape)
    face_bindings = list(getattr(shape, _FACE_COLORS_ATTR, ()))
    region_painters = list(getattr(shape, _REGION_PAINTERS_ATTR, ()))

    bd_shape.mesh(deflection, angular_deflection)

    pts_list: list[tuple[float, float, float]] = []
    tris_list: list[tuple[int, int, int]] = []
    tri_colors: list[tuple[float, float, float, float] | None] = []
    tri_brep_ids: list[int] = []
    has_face_override = bool(region_painters)
    offset = 0

    raw_faces = list(bd_shape.faces())
    for brep_idx, face in enumerate(raw_faces):
        raw_face = face.wrapped
        if raw_face is None:
            continue
        loc = TopLoc_Location()
        poly = BRep_Tool.Triangulation_s(raw_face, loc)
        if poly is None:
            continue
        trsf = loc.Transformation()
        reverse = raw_face.Orientation() == TopAbs_Orientation.TopAbs_REVERSED

        direct_color = _extract_color(face)
        face_rgba = _resolve_face_color(raw_face, face_bindings, direct_color if direct_color is not None else base_color)
        if face_rgba != base_color:
            has_face_override = True

        n_nodes = poly.NbNodes()
        for i in range(1, n_nodes + 1):
            node = poly.Node(i).Transformed(trsf)
            pts_list.append((node.X(), node.Y(), node.Z()))

        n_tris = poly.NbTriangles()
        for k in range(1, n_tris + 1):
            tri = poly.Triangle(k)
            if reverse:
                tris_list.append((tri.Value(1) + offset - 1, tri.Value(3) + offset - 1, tri.Value(2) + offset - 1))
            else:
                tris_list.append((tri.Value(1) + offset - 1, tri.Value(2) + offset - 1, tri.Value(3) + offset - 1))
            tri_colors.append(face_rgba)
            tri_brep_ids.append(brep_idx)

        offset += n_nodes

    if not pts_list or not tris_list:
        return np.zeros((0, 3), dtype=np.float64), np.zeros((0, 3), dtype=np.int64), None, []
    pts = np.asarray(pts_list, dtype=np.float64)
    tri_arr = np.asarray(tris_list, dtype=np.int64)
    if not np.isfinite(pts).all():
        raise ValueError('Nonfinite coordinates in tessellated B-Rep shape')

    welded_pts, welded_tris, valid_mask = weld_mesh(pts, tri_arr, dist=1e-5, return_mask=True)
    kept_brep_ids = [fid for fid, keep in zip(tri_brep_ids, valid_mask) if keep]
    brep_faces = _describe_brep_faces(raw_faces, kept_brep_ids, welded_pts, welded_tris)

    if not has_face_override:
        return welded_pts, welded_tris, None, brep_faces

    filtered_colors = [c for c, keep in zip(tri_colors, valid_mask) if keep]
    _apply_region_painters(welded_pts, welded_tris, filtered_colors, region_painters)
    return welded_pts, welded_tris, filtered_colors, brep_faces


def tessellate_shape_with_faces(
    shape: Any,
    deflection: float = 0.05,
    angular_deflection: float = 0.25,
) -> tuple[np.ndarray, np.ndarray, list[tuple[float, float, float, float] | None] | None]:
    """Tessellate a build123d/OCP shape in mm, welding vertices and tracking per-triangle colors."""
    pts, tris, face_colors, _ = _tessellate_shape_with_topology(
        shape, deflection=deflection, angular_deflection=angular_deflection
    )
    return pts, tris, face_colors


def tessellate_shape(
    shape: Any,
    deflection: float = 0.05,
    angular_deflection: float = 0.25,
) -> tuple[np.ndarray, np.ndarray]:
    """Tessellate a build123d/OCP shape in mm and weld vertices at 1e-5 mm."""
    pts, tris, _ = tessellate_shape_with_faces(shape, deflection=deflection, angular_deflection=angular_deflection)
    return pts, tris


def _tessellate_all(
    normalized_parts: list[tuple[str, str, Any]],
) -> tuple[list[dict[str, Any]], int, np.ndarray]:
    """Tessellate all parts with adaptive deflection to stay within 1..200,000 triangles."""
    last_total = 0
    for deflection in _DEFLECTION_STEPS:
        angular = min(0.5, 0.2 + deflection * 0.4)
        meshes: list[dict[str, Any]] = []
        total_tris = 0
        all_pts_list: list[np.ndarray] = []
        for raw_label, usd_id, shape in normalized_parts:
            pts_mm, tris, face_colors, brep_faces = _tessellate_shape_with_topology(
                shape, deflection=deflection, angular_deflection=angular
            )
            if len(tris) == 0:
                raise ValueError(f'Part {raw_label!r} produced empty geometry')
            total_tris += len(tris)
            all_pts_list.append(pts_mm)
            mesh_entry: dict[str, Any] = {
                'name': usd_id,
                'raw_label': raw_label,
                'points_mm': pts_mm,
                'points': pts_mm * 0.001,  # USD uses metres, Z-up
                'triangles': tris,
                'color': _extract_color(shape),
            }
            if face_colors is not None:
                mesh_entry['face_colors'] = face_colors
            if brep_faces:
                mesh_entry['brep_faces'] = brep_faces
            meshes.append(mesh_entry)
        last_total = total_tris
        if 0 < total_tris <= MAX_TRIANGLES:
            return meshes, total_tris, np.vstack(all_pts_list)

    raise ValueError(
        f'Preview requires 1–{MAX_TRIANGLES:,} triangles (got {last_total:,}); preserve detailed originals'
    )


def _export_brep_file(shape: Any, path: Path) -> None:
    """Write a lossless OpenCASCADE .brep file."""
    from OCP.BRepTools import BRepTools

    wrapped = _unwrap_shape(shape)
    if not BRepTools.Write_s(wrapped, str(path)):
        raise RuntimeError(f'Failed to export B-Rep to {path}')


def _export_step_file(normalized_parts: list[tuple[str, str, Any]], path: Path) -> None:
    """Export an exact B-Rep STEP assembly preserving part labels and colors."""
    import build123d as bd

    children = []
    for raw_label, usd_id, shape in normalized_parts:
        s = shape if isinstance(shape, bd.Shape) else bd.Shape(shape)
        s_copy = bd.Shape(s.wrapped)
        s_copy.label = usd_id
        color = _extract_color(shape)
        if color is not None:
            s_copy.color = bd.Color(*color)
        children.append(s_copy)
    compound = bd.Compound(label='Model', children=children)
    bd.export_step(compound, str(path))


def _publish_preview(directory: Path, data: bytes) -> dict[str, Any]:
    """Atomically replace the visible preview and return its content hash and file stat identity."""
    target = directory / 'model.usda'
    temporary = directory / ('.preview-' + uuid.uuid4().hex + '.usda')
    try:
        temporary.write_bytes(data)
        before = temporary.stat()
        os.replace(temporary, target)
        after = target.stat()
    finally:
        temporary.unlink(missing_ok=True)
    result: dict[str, Any] = {'sourceHash': hashlib.sha256(data).hexdigest()}
    if os.path.samestat(before, after) and (before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns):
        result['savedFileStat'] = ':'.join(str(value) for value in (
            after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns,
        ))
    return result


def _write_publish_checks(directory: Path, source_hash: str, checks_report: dict[str, Any]) -> None:
    """Atomically write the latest CAD publish checks beside `model.usda` for live viewer diagnostics."""
    if (
        not isinstance(checks_report, dict)
        or checks_report.get('status') == 'unavailable'
        or not isinstance(checks_report.get('checks'), list)
    ):
        return
    payload = {
        'version': 1,
        'sourceHash': source_hash,
        'status': checks_report['status'],
        'checks': checks_report['checks'],
    }
    target = directory / '.rumi-publish-checks.json'
    temporary = directory / ('.publish-checks-' + uuid.uuid4().hex + '.json')
    try:
        temporary.write_text(json.dumps(payload, separators=(',', ':')) + '\n', encoding='utf-8')
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def run_checks(usd: Path | str, model_directory: Path | str) -> dict[str, Any]:
    """Validate a published revision in a clean Python subprocess and return a bounded summary.

    Settings come from the nearest ancestor `.rumi/print-checks.json`, written by `cad_status`.
    Every infrastructure failure, including a timeout, yields status "unavailable".
    """
    resolved_dir = Path(model_directory).resolve()
    project = next(
        (parent for parent in (resolved_dir, *resolved_dir.parents)
         if (parent / '.rumi' / 'print-checks.json').is_file()),
        None,
    )
    if project is None:
        return _unavailable('Call cad_status in this project, then publish again.')
    scratch: Path | None = None
    try:
        checks_doc = json.loads((project / '.rumi' / 'print-checks.json').read_text(encoding='utf-8'))
        settings = checks_doc['settings']
        profile = checks_doc.get('profile')
        (project / '.rumi' / 'tmp').mkdir(parents=True, exist_ok=True)
        scratch = Path(tempfile.mkdtemp(prefix='check-', dir=project / '.rumi' / 'tmp'))
        output = scratch / 'result.json'
        request = scratch / 'request.json'
        request_payload: dict[str, Any] = {
            'input': str(usd),
            'output': str(output),
            'checkClearance': True,
            'stage': 'all',
            'volume': None,
            'settings': settings,
            'transform': {
                'scale': 1,
                'rotate': {'x': 0, 'y': 0, 'z': 0},
                'position': {'x': 0, 'y': 0, 'z': 0},
            },
        }
        if profile is not None:
            request_payload['profile'] = profile
        request.write_text(json.dumps(request_payload), encoding='utf-8')
        environment = {key: value for key, value in os.environ.items() if not key.startswith('PYTHON')}
        if 'PYTHONHOME' in os.environ:
            environment['PYTHONHOME'] = os.environ['PYTHONHOME']
        elif sys.prefix == sys.base_prefix:
            environment['PYTHONHOME'] = sys.prefix
        environment['PYTHONDONTWRITEBYTECODE'] = '1'
        environment['PYTHONNOUSERSITE'] = '1'
        completed = subprocess.run(
            [sys.executable, '-s', '-B', str(_HERE / 'validate.py'), str(request)],
            capture_output=True,
            text=True,
            timeout=CHECKS_TIMEOUT_SECONDS,
            env=environment,
            cwd=scratch,
        )
        if completed.returncode != 0:
            return _unavailable('Check process failed: ' + (completed.stdout + completed.stderr)[-300:])
        result = json.loads(output.read_text(encoding='utf-8'))
        summary: dict[str, Any] = {
            'status': 'needs_repair' if result.get('robotError') else result['status'],
            'checks': [
                {key: item[key] for key in ('code', 'count', 'severity', 'details') if key in item}
                for item in result['checks'] if item['count']
            ],
            'dimensionsMm': {axis: round(result['dimensions'][axis], 2) for axis in 'xyz'},
            'note': CHECKS_NOTE,
        }
        if result.get('printOrientations'):
            summary['printOrientations'] = result['printOrientations']
        if result.get('snapSummary'):
            summary['snapSummary'] = result['snapSummary']
        if result.get('robotError'):
            summary['assemblyError'] = str(result['robotError'])[:400]
        return summary
    except subprocess.TimeoutExpired:
        return _unavailable(f'Checks exceeded {CHECKS_TIMEOUT_SECONDS} seconds.')
    except Exception as error:
        return _unavailable(f'{type(error).__name__}: {error}')
    finally:
        if scratch is not None:
            shutil.rmtree(scratch, ignore_errors=True)


def publish(
    model_directory: str | Path,
    parts: Any,
    configure_assembly: Callable[[dict[str, Any]], Any] | None = None,
    assembly: dict[str, Any] | None = None,
    check: bool = True,
    features: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Atomically publish self-contained model.usda plus exact STEP and lossless B-Rep originals.

    Args:
        model_directory: Target `models/<name>` directory.
        parts: build123d Shape/Part/Solid/Compound, sequence of parts (with `.label` and optional `.color`),
            or dict `{name: shape}` in millimetres, Z-up.
        configure_assembly: Optional callback `configure_assembly(doc)` that mutates `doc['assembly']`
            and/or `doc['controls']` before serialization.
        assembly: Optional version-1 assembly dict (root, parts, connections, sequences, manufacturing,
            optional controls).
        check: When True, runs `cad/validate.py` in a clean subprocess and prints `RUMI_CHECKS <json>`.
        features: Optional extra badge evidence records from `recipe_evidence.make_feature`.

    Returns:
        Publication receipt dict matching `RUMI_MODEL <json>` (plus `'checks'` when `check=True`).
    """
    directory = Path(model_directory).resolve()
    directory.mkdir(parents=True, exist_ok=True)

    normalized = _normalize_parts(parts)
    meshes, triangles, all_pts_mm = _tessellate_all(normalized)
    part_ids = [usd_id for _, usd_id, _ in normalized]

    if assembly is not None:
        asm = json.loads(json.dumps(assembly))
        controls = asm.pop('controls', None)
    else:
        asm = {
            'version': 1,
            'root': part_ids[0],
            'parts': [{'id': pid, 'mesh': pid} for pid in part_ids],
            'connections': [],
            'sequences': [],
            'manufacturing': {'mode': 'print-in-place' if len(part_ids) == 1 else 'separate'},
        }
        controls = None

    if configure_assembly is not None:
        doc: dict[str, Any] = {'assembly': asm, 'controls': controls}
        returned = configure_assembly(doc)
        if isinstance(returned, dict) and 'assembly' in returned:
            doc = returned
        asm = doc['assembly']
        controls = doc.get('controls')

    require_separate_moving_parts(asm)

    usd_text = write_robot_usd(meshes, assembly=asm, controls=controls)
    data = usd_text.encode('utf-8')
    if not USD_MIN_BYTES <= len(data) <= USD_MAX_BYTES:
        raise ValueError('USD must fit 64 MiB')
    if b'@' in data:
        raise ValueError('USD must fit 64 MiB and contain no external assets; use embedded surface colours')

    # Round-trip validate before writing anything to disk.
    metadata = read_robot(usd_text)
    require_separate_moving_parts(metadata['assembly'])

    # Compute per-part print orientations for the revision receipt, keeping snap flexures flat when possible.
    flexure_axes_by_part: dict[str, list[list[float]]] = {}
    for flex in metadata['assembly'].get('manufacturing', {}).get('snapFlexures', ()):
        pid = flex.get('part')
        c_ax = flex.get('cantileverAxis')
        if isinstance(pid, str) and isinstance(c_ax, (list, tuple)) and len(c_ax) == 3:
            flexure_axes_by_part.setdefault(pid, []).append(list(c_ax))
    print_orientations = {
        mesh['name']: analyze_part_print_orientation(
            mesh['points_mm'],
            mesh['triangles'],
            overhang_degrees=45.0,
            brep_shape=shape,
            flexure_axes=flexure_axes_by_part.get(mesh['name']),
        )
        for mesh, (_, _, shape) in zip(meshes, normalized)
    }

    # Save immutable revision files.
    revision = directory / 'revisions' / uuid.uuid4().hex
    revision.mkdir(parents=True, exist_ok=False)
    usd_path = revision / 'model.usda'
    step_path = revision / 'model.step'
    brep_path = revision / 'model.brep'
    parts_dir = revision / 'parts'
    parts_dir.mkdir(parents=True, exist_ok=False)

    usd_path.write_bytes(data)
    _export_step_file(normalized, step_path)

    import build123d as bd
    compound_children = [
        (s if isinstance(s, bd.Shape) else bd.Shape(s)) for _, _, s in normalized
    ]
    _export_brep_file(bd.Compound(children=compound_children), brep_path)
    for _, usd_id, shape in normalized:
        _export_brep_file(shape, parts_dir / f'{usd_id}.brep')

    assembly_manifest = {
        'version': 1,
        'assembly': metadata['assembly'],
        'controls': metadata.get('controls'),
        'parts': [
            {
                'id': usd_id,
                'label': raw_label,
                'brep': f'parts/{usd_id}.brep',
                'color': list(_extract_color(shape)) if _extract_color(shape) is not None else None,
                **(
                    {'faceColors': serialized_faces}
                    if (serialized_faces := _serialize_face_colors(shape)) is not None
                    else {}
                ),
            }
            for raw_label, usd_id, shape in normalized
        ],
    }
    (revision / 'assembly.json').write_text(json.dumps(assembly_manifest, indent=2) + '\n', encoding='utf-8')

    low = all_pts_mm.min(axis=0)
    high = all_pts_mm.max(axis=0)
    report: dict[str, Any] = {
        'step': str(step_path),
        'brep': str(brep_path),
        'revisionUsd': str(usd_path),
        'preview': str(directory / 'model.usda'),
        'triangles': triangles,
        'parts': [part['mesh'] for part in metadata['assembly']['parts']],
        'dimensionsMm': {axis: float(high[i] - low[i]) for i, axis in enumerate('xyz')},
        'printReady': False,
        'printOrientations': print_orientations,
    }

    parts_by_name = {raw_label: shape for raw_label, _, shape in normalized}
    for _, usd_id, shape in normalized:
        parts_by_name.setdefault(usd_id, shape)
    badge_features = published_features(parts_by_name, metadata['assembly'], extra_features=features)
    receipt = dict(report, badgeFeatures=badge_features) if badge_features else report
    (revision / 'report.json').write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')

    report.update(_publish_preview(directory, data))
    print('RUMI_MODEL ' + json.dumps(report))
    if check:
        report['checks'] = run_checks(usd_path, directory)
        _write_publish_checks(directory, report['sourceHash'], report['checks'])
        print('RUMI_CHECKS ' + json.dumps(report['checks'], separators=(',', ':')))
    return report


def restore_revision(model_directory: str | Path, revision: str) -> dict[str, Any]:
    """Atomically restore a saved revision's exact USD without rebuilding or modifying its original.

    `revision` is a direct child directory name under `model_directory/revisions`. Both the saved
    self-contained USD and editable B-Rep/STEP original must exist there without symlinks.
    """
    directory = Path(model_directory).resolve()
    revisions = directory / 'revisions'
    if not isinstance(revision, str) or not revision or Path(revision).name != revision or revision in ('.', '..'):
        raise ValueError('Select one saved revision directory name')
    saved = revisions / revision
    if revisions.is_symlink() or saved.is_symlink() or not saved.is_dir() or saved.resolve().parent != revisions.resolve():
        raise ValueError('Revision must be inside this model')

    usd = saved / 'model.usda'
    step = saved / 'model.step'
    brep = saved / 'model.brep'
    if usd.is_symlink() or not usd.is_file():
        raise ValueError('Revision requires a saved model.usda file')
    if step.is_symlink() or brep.is_symlink():
        raise ValueError('Revision files may not be symbolic links')
    has_step = step.is_file()
    has_brep = brep.is_file()
    if not (has_step or has_brep):
        raise ValueError('Revision requires saved model.step or model.brep originals')

    if not USD_MIN_BYTES <= usd.stat().st_size <= USD_MAX_BYTES:
        raise ValueError('Saved USD must fit 64 MiB')
    data = usd.read_bytes()
    if not data.startswith(b'#usda 1.0') or b'@' in data:
        raise ValueError('Restore a self-contained ASCII USD layer')
    text = data.decode('utf-8')
    validate_usda_text(text)
    read_robot(text)

    published = _publish_preview(directory, data)
    (directory / '.rumi-publish-checks.json').unlink(missing_ok=True)
    report: dict[str, Any] = {
        'step': str(step) if has_step else None,
        'brep': str(brep) if has_brep else None,
        'revisionUsd': str(usd),
        'preview': str(directory / 'model.usda'),
        'printReady': False,
        'validation': 'pending',
        **published,
    }
    print('RUMI_MODEL ' + json.dumps(report))
    return report


# -------------------------------------------------------------------- B-Rep import helpers

def import_step(path: str | Path) -> Any:
    """Import an exact B-Rep STEP file using build123d."""
    import build123d as bd

    resolved = Path(path).resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f'STEP file not found: {resolved}')
    return bd.import_step(str(resolved))


def import_brep(path: str | Path) -> Any:
    """Import a lossless OpenCASCADE .brep file (or revision parts directory) using build123d."""
    import build123d as bd

    resolved = Path(path).resolve()
    if resolved.is_dir():
        manifest_path = resolved / 'assembly.json'
        if manifest_path.is_file():
            manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
            loaded = []
            for entry in manifest.get('parts', []):
                part_path = resolved / entry['brep']
                shape = bd.import_brep(str(part_path))
                shape.label = entry.get('label') or entry['id']
                if entry.get('color') is not None:
                    shape.color = bd.Color(*entry['color'])
                if entry.get('faceColors'):
                    all_faces = list(shape.faces())
                    for face_idx, rgba in entry['faceColors']:
                        if isinstance(face_idx, int) and 0 <= face_idx < len(all_faces):
                            paint_faces(shape, all_faces[face_idx], rgba)
                loaded.append(shape)
            return loaded
        raise FileNotFoundError(f'No assembly.json in directory: {resolved}')
    if not resolved.is_file():
        raise FileNotFoundError(f'BREP file not found: {resolved}')
    return bd.import_brep(str(resolved))


# -------------------------------------------------------------------- control recipes & B-Rep cut

def _validate_fields_recipe(recipe: dict[str, Any]) -> None:
    fields, values = recipe.get('fields'), recipe.get('values')
    if not isinstance(fields, list) or not 1 <= len(fields) <= 12 or not isinstance(values, dict):
        raise ValueError('Provide 1–12 fields and numeric values')
    keys: set[str] = set()
    for field in fields:
        key = field.get('key')
        if key not in values or key in keys:
            raise ValueError('Invalid field binding')
        keys.add(key)
        if not isinstance(values[key], (int, float)) or not math.isfinite(values[key]) or not -1 <= values[key] <= 1:
            raise ValueError('Field values must be within -1..1')
        for name in ('origin', 'spacing', 'dimensions'):
            v = field.get(name)
            if not isinstance(v, list) or len(v) != 3 or any(not isinstance(n, (int, float)) or not math.isfinite(n) for n in v):
                raise ValueError('Invalid field ' + name)
        nx, ny, nz = field['dimensions']
        offsets = field.get('offsets')
        if not isinstance(offsets, list) or len(offsets) != nx * ny * nz * 3:
            raise ValueError('Invalid field offsets')
    if keys != set(values):
        raise ValueError('Every value must bind a field')


def _validate_surface_recipe(recipe: dict[str, Any]) -> None:
    parts = recipe.get('parts')
    if not isinstance(parts, list) or not parts or len(parts) > 16 or any(not isinstance(name, str) or not name for name in parts):
        raise ValueError('Surface deformation needs exact mesh names')
    form = recipe.get('form')
    if not isinstance(form, dict) or form.get('kind') not in ('profile', 'ring', 'channel', 'facet'):
        raise ValueError('Choose a surface form: profile, ring, channel or facet')
    values = recipe.get('values')
    if not isinstance(values, dict) or not values:
        raise ValueError('Surface recipe requires numeric values')
    for key, val in values.items():
        if not isinstance(val, (int, float)) or not math.isfinite(val) or abs(val) > 1000:
            raise ValueError('Invalid surface value: ' + str(key))


def load_control_recipe(path: str | Path, verify_source: bool = True) -> dict[str, Any]:
    """Load and validate a frozen v1 viewer_controls recipe JSON."""
    recipe = json.loads(Path(path).read_text(encoding='utf-8'))
    if (
        recipe.get('version') != 1
        or not recipe.get('frozen')
        or recipe.get('operation') not in ('bulge', 'bend', 'twist', 'taper', 'cut', 'fields', 'surface')
    ):
        raise ValueError('Use a frozen v1 recipe from viewer_controls')

    values = recipe.get('values', {})
    op = recipe['operation']
    if op == 'fields':
        _validate_fields_recipe(recipe)
    elif op == 'surface':
        _validate_surface_recipe(recipe)
    else:
        for key in ('amount', 'spread', 'peakX', 'peakY', 'falloff', 'angle'):
            val = values.get(key)
            if not isinstance(val, (int, float)) or not math.isfinite(val) or not 0 <= val <= 1:
                raise ValueError('Invalid control value: ' + key)
        for key in ('center', 'radii', 'direction'):
            vec = recipe.get(key)
            if not isinstance(vec, list) or len(vec) != 3 or any(not isinstance(n, (int, float)) or not math.isfinite(n) for n in vec):
                raise ValueError('Invalid frame: ' + key)
        if min(recipe['radii']) <= 0 or sum(n * n for n in recipe['direction']) < 1e-6 or not 0 < recipe['limit'] <= min(recipe['radii']):
            raise ValueError('Invalid deformation extent')

    parts = recipe.get('parts')
    if not isinstance(parts, list) or any(not isinstance(name, str) or not name for name in parts):
        raise ValueError('Recipe parts must be a list of exact mesh names')

    if verify_source:
        source_path = Path(recipe['source'])
        if hashlib.sha256(source_path.read_bytes()).hexdigest() != recipe['sourceHash']:
            raise ValueError('Source model changed; reopen shape controls')

    return recipe


def cut_plane(recipe: dict[str, Any]) -> tuple[np.ndarray, np.ndarray]:
    """Return (unit_normal, point_mm) of the retained half-space matching viewer cutPlane."""
    direction = np.asarray(recipe['direction'], dtype=np.float64)
    n = direction / np.linalg.norm(direction)
    up = np.array([0.0, 0.0, 1.0] if abs(n[2]) < 0.9 else [0.0, 1.0, 0.0], dtype=np.float64)
    u = np.cross(up, n)
    u = u / np.linalg.norm(u)
    v = np.cross(n, u)
    a = recipe['values']
    raw_normal = (
        n
        - v * math.tan((a['angle'] - 0.5) * math.pi * 2.0 / 3.0)
        - u * math.tan((a['spread'] - 0.5) * math.pi * 2.0 / 3.0)
    )
    normal = raw_normal / np.linalg.norm(raw_normal)
    point = np.asarray(recipe['center'], dtype=np.float64) + n * ((a['amount'] * 2.0 - 1.0) * float(recipe['limit']))
    return normal, point


def cut_solid(part: Any, recipe: dict[str, Any]) -> Any:
    """Apply a frozen `cut` viewer_controls recipe as an exact B-Rep half-space intersection.

    Retains the half-space `(x - point) · normal >= 0`, preserving `.label` and `.color`.
    """
    import build123d as bd

    if recipe.get('operation') != 'cut':
        raise ValueError('cut_solid requires a frozen cut recipe')
    normal, point = cut_plane(recipe)

    shape = part if isinstance(part, bd.Shape) else bd.Shape(part)
    bbox = shape.bounding_box()
    corners = np.array([
        [x, y, z]
        for x in (bbox.min.X, bbox.max.X)
        for y in (bbox.min.Y, bbox.max.Y)
        for z in (bbox.min.Z, bbox.max.Z)
    ], dtype=np.float64)
    extent = float(np.max(np.linalg.norm(corners - point, axis=1))) * 2.0 + 10.0

    plane = bd.Plane(
        origin=bd.Vector(float(point[0]), float(point[1]), float(point[2])),
        z_dir=bd.Vector(float(normal[0]), float(normal[1]), float(normal[2])),
    )
    box_loc = plane.location * bd.Pos(0, 0, extent)
    cutter = box_loc * bd.Box(extent * 2.0, extent * 2.0, extent * 2.0)

    trimmed = shape.intersect(cutter)
    if trimmed is None or not trimmed.solids():
        raise ValueError('The cut removes the entire solid; reopen controls and adjust the cut plane')

    if len(trimmed.solids()) == 1:
        result = trimmed.solids()[0]
    else:
        result = trimmed
    if getattr(part, 'label', None):
        result.label = part.label
    color = _extract_color(part)
    if color is not None:
        result.color = bd.Color(*color)
    return result


def summarize_control_recipe(recipe: dict[str, Any]) -> dict[str, Any]:
    """Summarize a frozen viewer_controls recipe into exact mm B-Rep engineering parameters.

    For `cut` recipes, includes the exact plane normal and origin for `cut_solid()`.
    For visual deformation recipes (`bulge`, `bend`, `twist`, `taper`, `fields`, `surface`),
    returns quantitative dimensions, offsets, angles, and region bounds so a CAD script
    can translate the kid's visual intent into exact parametric build123d features.
    """
    op = recipe['operation']
    summary: dict[str, Any] = {
        'operation': op,
        'parts': list(recipe.get('parts', [])),
        'exactBRepHelper': 'cut_solid(part, recipe)' if op == 'cut' else None,
    }
    if op == 'cut':
        normal, point = cut_plane(recipe)
        summary['plane'] = {
            'originMm': [round(float(v), 3) for v in point],
            'retainedNormal': [round(float(v), 5) for v in normal],
        }
        return summary

    if op in ('bulge', 'bend', 'twist', 'taper'):
        a = recipe['values']
        direction = np.asarray(recipe['direction'], dtype=np.float64)
        n = direction / np.linalg.norm(direction)
        up = np.array([0.0, 0.0, 1.0] if abs(n[2]) < 0.9 else [0.0, 1.0, 0.0], dtype=np.float64)
        u = np.cross(up, n)
        u = u / np.linalg.norm(u)
        v = np.cross(n, u)
        radii = [float(r) for r in recipe['radii']]
        peak_center = (
            np.asarray(recipe['center'], dtype=np.float64)
            + u * ((a['peakX'] - 0.5) * radii[0])
            + v * ((a['peakY'] - 0.5) * radii[1])
        )
        strength = a['amount'] * 2.0 - 1.0
        spread = 0.5 + a['spread']
        summary['region'] = {
            'centerMm': [round(float(x), 3) for x in peak_center],
            'direction': [round(float(x), 5) for x in n],
            'effectiveRadiiMm': [round(r * spread, 3) for r in radii],
            'falloffExponent': round(1.5 + 4.0 * a['falloff'], 3),
        }
        if op == 'bulge':
            tilt_deg = (a['angle'] - 0.5) * 120.0
            summary['amplitudeMm'] = round(strength * float(recipe['limit']), 3)
            summary['tiltDegrees'] = round(tilt_deg, 2)
        elif op == 'taper':
            summary['scaleFactor'] = round(1.0 + strength * 0.6, 4)
        else:
            summary['maxAngleDegrees'] = round(strength * 90.0, 2)
        return summary

    if op == 'fields':
        field_summaries = []
        for field in recipe['fields']:
            key = field['key']
            val = float(recipe['values'][key])
            offsets = np.asarray(field['offsets'], dtype=np.float64).reshape(-1, 3) * val
            mags = np.linalg.norm(offsets, axis=1)
            max_idx = int(np.argmax(mags)) if len(mags) else 0
            origin = np.asarray(field['origin'], dtype=np.float64)
            spacing = np.asarray(field['spacing'], dtype=np.float64)
            dims = np.asarray(field['dimensions'], dtype=np.int64)
            extent = origin + spacing * (dims - 1)
            field_summaries.append({
                'key': key,
                'value': round(val, 4),
                'boxMinMm': [round(float(x), 3) for x in origin],
                'boxMaxMm': [round(float(x), 3) for x in extent],
                'maxDisplacementMm': round(float(mags[max_idx]) if len(mags) else 0.0, 3),
                'peakVectorMm': [round(float(x), 3) for x in offsets[max_idx]] if len(mags) else [0.0, 0.0, 0.0],
            })
        summary['fields'] = field_summaries
        return summary

    if op == 'surface':
        summary['form'] = recipe['form']
        summary['values'] = {k: round(float(v), 4) for k, v in recipe['values'].items()}
        if 'uAt' in recipe:
            summary['frontAngleDegrees'] = float(recipe['uAt'])
        return summary

    return summary


# -------------------------------------------------------------------- exact B-Rep clearance & pose sweeps

def _unwrap_cad_shape(obj: Any) -> Any:
    """Return the underlying OpenCASCADE TopoDS_Shape for a CadPart, build123d Shape, or raw TopoDS_Shape."""
    if hasattr(obj, 'shape') and hasattr(obj.shape, 'wrapped'):
        return obj.shape.wrapped
    if hasattr(obj, 'wrapped'):
        return obj.wrapped
    return obj


def _parse_axis_vec(axis: Any) -> np.ndarray:
    """Normalize an axis specification ('X', '-Y', '+Z', or 3-vector) to a unit float64 vector."""
    if isinstance(axis, str):
        key = axis.strip().upper()
        named = {
            'X': (1.0, 0.0, 0.0), '+X': (1.0, 0.0, 0.0), '-X': (-1.0, 0.0, 0.0),
            'Y': (0.0, 1.0, 0.0), '+Y': (0.0, 1.0, 0.0), '-Y': (0.0, -1.0, 0.0),
            'Z': (0.0, 0.0, 1.0), '+Z': (0.0, 0.0, 1.0), '-Z': (0.0, 0.0, -1.0),
        }
        if key not in named:
            raise ValueError(f'Unknown axis name: {axis!r}')
        return np.array(named[key], dtype=np.float64)
    arr = np.asarray(axis, dtype=np.float64).reshape(3)
    norm = float(np.linalg.norm(arr))
    if not math.isfinite(norm) or norm < 1e-12:
        raise ValueError(f'Axis vector must be nonzero, got {axis!r}')
    return arr / norm


def _build_pose_trsf(spec: Any) -> Any:
    """Build an OpenCASCADE gp_Trsf from a build123d Location, dict, or sequence of transform dicts."""
    import build123d as bd
    from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec

    if isinstance(spec, bd.Location):
        return spec.wrapped.Transformation()
    if type(spec).__name__ == 'TopLoc_Location':
        return spec.Transformation()
    if type(spec).__name__ == 'gp_Trsf':
        return spec

    steps = list(spec) if isinstance(spec, (list, tuple)) else [spec]
    total = gp_Trsf()
    for step in steps:
        if isinstance(step, bd.Location):
            step_trsf = step.wrapped.Transformation()
            total = step_trsf.Multiplied(total)
            continue
        if not isinstance(step, dict):
            raise TypeError(f'Unsupported pose transform entry: {type(step).__name__}')
        if 'rotate' in step and step['rotate'] is not None:
            rot = step['rotate']
            if isinstance(rot, dict):
                pivot = rot.get('pivot', (0.0, 0.0, 0.0))
                axis = rot['axis']
                degrees = float(rot['degrees'])
            elif isinstance(rot, (list, tuple)) and len(rot) == 3:
                pivot, axis, degrees = rot[0], rot[1], float(rot[2])
            else:
                raise ValueError('rotate spec must be {axis, degrees, pivot?} or (pivot, axis, degrees)')
            p = np.asarray(pivot, dtype=np.float64).reshape(3)
            u = _parse_axis_vec(axis)
            r_trsf = gp_Trsf()
            r_trsf.SetRotation(
                gp_Ax1(gp_Pnt(float(p[0]), float(p[1]), float(p[2])), gp_Dir(float(u[0]), float(u[1]), float(u[2]))),
                math.radians(degrees),
            )
            total = r_trsf.Multiplied(total)
        if 'translate' in step and step['translate'] is not None:
            delta = np.asarray(step['translate'], dtype=np.float64).reshape(3)
            t_trsf = gp_Trsf()
            t_trsf.SetTranslation(gp_Vec(float(delta[0]), float(delta[1]), float(delta[2])))
            total = t_trsf.Multiplied(total)
    return total


def _trsf_matrix_and_offset(trsf: Any) -> tuple[np.ndarray, np.ndarray]:
    """Extract (3x3 linear matrix, 3-vector translation) from an OpenCASCADE gp_Trsf."""
    mat = np.array(
        [[float(trsf.Value(r, c)) for c in (1, 2, 3)] for r in (1, 2, 3)],
        dtype=np.float64,
    )
    vec = np.array([float(trsf.Value(r, 4)) for r in (1, 2, 3)], dtype=np.float64)
    return mat, vec


def _extract_brep_clearance_cache(ocp_shape: Any) -> dict[str, Any]:
    """Precompute per-face AABBs, 8 box corners, and one vertex per solid for fast exact B-Rep queries."""
    from OCP.Bnd import Bnd_Box
    from OCP.BRep import BRep_Tool
    from OCP.BRepBndLib import BRepBndLib
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID, TopAbs_VERTEX
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    faces: list[Any] = []
    mins_list: list[tuple[float, float, float]] = []
    maxs_list: list[tuple[float, float, float]] = []
    exp = TopExp_Explorer(ocp_shape, TopAbs_FACE)
    while exp.More():
        face = TopoDS.Face(exp.Current())
        bb = Bnd_Box()
        BRepBndLib.Add_s(face, bb, False)
        if not bb.IsVoid():
            c0, c1 = bb.CornerMin(), bb.CornerMax()
            faces.append(face)
            mins_list.append((float(c0.X()), float(c0.Y()), float(c0.Z())))
            maxs_list.append((float(c1.X()), float(c1.Y()), float(c1.Z())))
        exp.Next()

    if faces:
        mins = np.asarray(mins_list, dtype=np.float64)
        maxs = np.asarray(maxs_list, dtype=np.float64)
        # 8 conservative AABB corners per face for O(1) rigid-transform bound updates.
        xs = np.stack((mins[:, 0], maxs[:, 0]), axis=1)
        ys = np.stack((mins[:, 1], maxs[:, 1]), axis=1)
        zs = np.stack((mins[:, 2], maxs[:, 2]), axis=1)
        corners = np.empty((len(faces), 8, 3), dtype=np.float64)
        idx = 0
        for ix in (0, 1):
            for iy in (0, 1):
                for iz in (0, 1):
                    corners[:, idx, 0] = xs[:, ix]
                    corners[:, idx, 1] = ys[:, iy]
                    corners[:, idx, 2] = zs[:, iz]
                    idx += 1
        lo = mins.min(axis=0)
        hi = maxs.max(axis=0)
    else:
        mins = np.zeros((0, 3), dtype=np.float64)
        maxs = np.zeros((0, 3), dtype=np.float64)
        corners = np.zeros((0, 8, 3), dtype=np.float64)
        lo = np.zeros(3, dtype=np.float64)
        hi = np.zeros(3, dtype=np.float64)

    solid_points: list[Any] = []
    sexp = TopExp_Explorer(ocp_shape, TopAbs_SOLID)
    while sexp.More():
        vexp = TopExp_Explorer(sexp.Current(), TopAbs_VERTEX)
        if vexp.More():
            solid_points.append(BRep_Tool.Pnt_s(TopoDS.Vertex(vexp.Current())))
        sexp.Next()

    return {
        'shape': ocp_shape,
        'faces': faces,
        'mins': mins,
        'maxs': maxs,
        'corners': corners,
        'lo': lo,
        'hi': hi,
        'solid_points': solid_points,
        'trsf': None,
        'inv_trsf': None,
        'top_loc': None,
    }


def _transform_clearance_cache(base: dict[str, Any], trsf: Any) -> dict[str, Any]:
    """Produce a zero-copy transformed clearance cache from a rest-pose cache and gp_Trsf."""
    from OCP.TopLoc import TopLoc_Location

    mat, offset = _trsf_matrix_and_offset(trsf)
    if len(base['faces']) > 0:
        moved_corners = base['corners'] @ mat.T + offset
        mins = moved_corners.min(axis=1)
        maxs = moved_corners.max(axis=1)
        lo = mins.min(axis=0)
        hi = maxs.max(axis=0)
    else:
        mins = base['mins']
        maxs = base['maxs']
        lo = base['lo']
        hi = base['hi']
    top_loc = TopLoc_Location(trsf)
    return {
        'shape': base['shape'],
        'faces': base['faces'],
        'mins': mins,
        'maxs': maxs,
        'corners': base['corners'],
        'lo': lo,
        'hi': hi,
        'solid_points': base['solid_points'],
        'trsf': trsf,
        'inv_trsf': trsf.Inverted(),
        'top_loc': top_loc,
    }


def _face_at(cache: dict[str, Any], index: int) -> Any:
    face = cache['faces'][index]
    top_loc = cache['top_loc']
    return face.Moved(top_loc) if top_loc is not None else face


def _shape_at(cache: dict[str, Any]) -> Any:
    top_loc = cache['top_loc']
    return cache['shape'].Moved(top_loc) if top_loc is not None else cache['shape']


def _distance_cached(
    cache_a: dict[str, Any],
    cache_b: dict[str, Any],
    limit: float | None = None,
) -> float | None:
    """Exact minimum surface-to-surface B-Rep distance (mm) between two cached shapes.

    When `limit` is provided, returns `None` whenever the exact distance strictly exceeds `limit`.
    """
    from OCP.BRep import BRep_Builder
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.TopAbs import TopAbs_IN, TopAbs_ON
    from OCP.TopoDS import TopoDS_Compound

    fa = cache_a['faces']
    fb = cache_b['faces']
    if not fa or not fb:
        ext = BRepExtrema_DistShapeShape(_shape_at(cache_a), _shape_at(cache_b))
        ext.Perform()
        if not ext.IsDone():
            raise RuntimeError('BRepExtrema_DistShapeShape failed')
        val = float(ext.Value())
        return None if (limit is not None and val > limit) else val

    # Coarse solid AABB short-circuit when a limit is requested.
    sep = np.maximum(0.0, np.maximum(cache_a['lo'] - cache_b['hi'], cache_b['lo'] - cache_a['hi']))
    coarse_d = float(np.linalg.norm(sep))
    if limit is not None and coarse_d > limit + 1e-6:
        return None

    # Exact solid containment check when overall AABBs overlap.
    if coarse_d <= 1e-6:
        for src, dst in ((cache_a, cache_b), (cache_b, cache_a)):
            src_trsf = src['trsf']
            dst_inv = dst['inv_trsf']
            dst_shape = dst['shape']
            for pnt in src['solid_points']:
                p = pnt.Transformed(src_trsf) if src_trsf is not None else pnt
                if dst_inv is not None:
                    p = p.Transformed(dst_inv)
                if BRepClass3d_SolidClassifier(dst_shape, p, 1e-7).State() in (TopAbs_IN, TopAbs_ON):
                    return 0.0

    if len(fa) * len(fb) <= 64:
        ext = BRepExtrema_DistShapeShape(_shape_at(cache_a), _shape_at(cache_b))
        ext.Perform()
        if not ext.IsDone():
            raise RuntimeError('BRepExtrema_DistShapeShape failed')
        val = float(ext.Value())
        return None if (limit is not None and val > limit) else val

    # Vectorized face-AABB lower-bound matrix.
    amin, amax = cache_a['mins'], cache_a['maxs']
    bmin, bmax = cache_b['mins'], cache_b['maxs']
    d_ab = np.maximum(0.0, np.maximum(amin[:, None, :] - bmax[None, :, :], bmin[None, :, :] - amax[:, None, :]))
    dist2 = (d_ab * d_ab).sum(axis=2)

    if limit is not None and float(dist2.min()) > (limit + 1e-6) ** 2:
        return None

    # Evaluate up to 4 nearest face-AABB pairs to tighten the branch-and-bound upper bound.
    flat = dist2.ravel()
    seed_count = min(4, len(flat))
    if seed_count < len(flat):
        top_flat = np.argpartition(flat, seed_count - 1)[:seed_count]
        top_flat = top_flat[np.argsort(flat[top_flat])]
    else:
        top_flat = np.argsort(flat)

    n_b = len(fb)
    ub = math.inf
    evaluated_seeds = 0
    for flat_idx in top_flat:
        if limit is not None and float(flat[flat_idx]) > (limit + 1e-6) ** 2:
            break
        if float(flat[flat_idx]) > (ub + 1e-6) ** 2:
            break
        bi, bj = divmod(int(flat_idx), n_b)
        seed = BRepExtrema_DistShapeShape(_face_at(cache_a, bi), _face_at(cache_b, bj))
        seed.Perform()
        if seed.IsDone():
            evaluated_seeds += 1
            val = float(seed.Value())
            if val < ub:
                ub = val
            if ub <= 1e-9:
                return 0.0

    if evaluated_seeds == 0 and limit is not None:
        return None

    bound = min(ub, limit) if limit is not None else ub
    if not math.isfinite(bound):
        ext = BRepExtrema_DistShapeShape(_shape_at(cache_a), _shape_at(cache_b))
        ext.Perform()
        if not ext.IsDone():
            raise RuntimeError('BRepExtrema_DistShapeShape failed')
        val = float(ext.Value())
        return None if (limit is not None and val > limit) else val

    close_mask = dist2 <= (bound + 1e-6) ** 2
    ia = np.nonzero(close_mask.any(axis=1))[0]
    ib = np.nonzero(close_mask.any(axis=0))[0]
    if len(ia) == 0 or len(ib) == 0:
        return None if (limit is not None and ub > limit) else ub
    if len(ia) == 1 and len(ib) == 1 and ub <= bound:
        return None if (limit is not None and ub > limit) else ub

    bldr = BRep_Builder()
    ca = TopoDS_Compound()
    bldr.MakeCompound(ca)
    for idx in ia:
        bldr.Add(ca, _face_at(cache_a, int(idx)))
    cb = TopoDS_Compound()
    bldr.MakeCompound(cb)
    for idx in ib:
        bldr.Add(cb, _face_at(cache_b, int(idx)))
    ext = BRepExtrema_DistShapeShape(ca, cb)
    ext.Perform()
    if not ext.IsDone():
        ext_full = BRepExtrema_DistShapeShape(_shape_at(cache_a), _shape_at(cache_b))
        ext_full.Perform()
        if not ext_full.IsDone():
            raise RuntimeError('BRepExtrema_DistShapeShape failed')
        val = float(ext_full.Value())
        return None if (limit is not None and val > limit) else val
    val = min(ub, float(ext.Value()))
    return None if (limit is not None and val > limit) else val


def distance(a: Any, b: Any, limit: float | None = None) -> float | None:
    """Exact OpenCASCADE minimum surface-to-surface distance (mm) using face-AABB pruning.

    When `limit` is provided, returns `None` if the exact distance strictly exceeds `limit`.
    """
    cache_a = _extract_brep_clearance_cache(_unwrap_cad_shape(a))
    cache_b = _extract_brep_clearance_cache(_unwrap_cad_shape(b))
    return _distance_cached(cache_a, cache_b, limit=limit)


def _normalize_obstacles(obstacles: Any) -> list[tuple[str, dict[str, Any]]]:
    """Normalize obstacles into `(name, clearance_cache)` pairs."""
    if isinstance(obstacles, dict):
        items = list(obstacles.items())
    elif isinstance(obstacles, (list, tuple)):
        items = []
        for idx, item in enumerate(obstacles):
            name = getattr(item, 'name', None) or getattr(item, 'label', None) or f'obstacle_{idx}'
            items.append((str(name), item))
    else:
        name = getattr(obstacles, 'name', None) or getattr(obstacles, 'label', None) or 'obstacle'
        items = [(str(name), obstacles)]
    if not items:
        raise ValueError('check_poses requires at least one obstacle shape')
    return [(name, _extract_brep_clearance_cache(_unwrap_cad_shape(shape))) for name, shape in items]


def check_poses(
    moving: Any,
    obstacles: Any,
    poses: Any,
    limit: float | None = None,
) -> list[dict[str, Any]]:
    """Measure exact B-Rep clearance of `moving` against static `obstacles` across many poses.

    Precomputes obstacle and rest-pose face bounds once so sweeping 15–50 poses takes ~1 second
    instead of minutes. Each entry in `poses` may be `(label, spec)` or a bare `spec`, where
    `spec` is a transform dict (`{'rotate': ..., 'translate': ...}`), a list of transform dicts,
    a `build123d.Location`, or a pre-transformed `CadPart`/`build123d.Shape`.
    """
    if limit is not None and (not math.isfinite(float(limit)) or float(limit) < 0.0):
        raise ValueError('limit must be a finite non-negative number in millimetres')
    limit_val = float(limit) if limit is not None else None
    obs_caches = _normalize_obstacles(obstacles)
    moving_base = _extract_brep_clearance_cache(_unwrap_cad_shape(moving))

    results: list[dict[str, Any]] = []
    for idx, entry in enumerate(poses):
        if isinstance(entry, tuple) and len(entry) == 2 and isinstance(entry[0], (str, int, float)):
            label, spec = entry[0], entry[1]
        else:
            label, spec = idx, entry

        if hasattr(spec, 'shape') and hasattr(spec.shape, 'wrapped') or hasattr(spec, 'wrapped') and type(spec).__name__ != 'Location' or type(spec).__name__.startswith('TopoDS_'):
            pose_cache = _extract_brep_clearance_cache(_unwrap_cad_shape(spec))
        else:
            trsf = _build_pose_trsf(spec)
            pose_cache = _transform_clearance_cache(moving_base, trsf)

        best_dist: float | None = None
        best_obs: str | None = None
        cur_limit = limit_val
        for obs_name, obs_cache in obs_caches:
            d = _distance_cached(pose_cache, obs_cache, limit=cur_limit)
            if d is None:
                continue
            if best_dist is None or d < best_dist:
                best_dist = d
                best_obs = obs_name
                cur_limit = d if cur_limit is None else min(cur_limit, d)
                if best_dist <= 1e-9:
                    break

        record: dict[str, Any] = {
            'label': label,
            'distanceMm': best_dist,
            'obstacle': best_obs,
        }
        if best_dist is None and limit_val is not None:
            record['exceedsLimitMm'] = limit_val
        results.append(record)
    return results

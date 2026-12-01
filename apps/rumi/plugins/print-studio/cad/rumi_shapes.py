"""Exact build123d B-Rep builder for canonical Rumi shape-ribbon op trees.

Load via ``runpy.run_path(status['shapes'])`` from ``cad_status``. Every op
(``revolve``, ``sweep``, ``loft``, ``extrude``, ``compose``) mirrors the Three.js
preview in ``viewer/ribbon/geometry.js`` in millimetres, Z up.
"""

from __future__ import annotations

import math
from typing import Any


def _section_face(bd: Any, shape: str, rx: float, ry: float, sides: int = 6) -> Any:
    """Create a centered 2D Face on Plane.XY for sweep or loft sections."""
    rx = max(float(rx), 0.05)
    ry = max(float(ry), 0.05)
    if shape == 'rect':
        pts = [(-rx, -ry), (rx, -ry), (rx, ry), (-rx, ry)]
        return bd.make_face(bd.Wire.make_polygon([bd.Vector(x, y, 0) for x, y in pts], close=True))
    if shape in ('oct', 'chamfer_rect'):
        cx, cy = rx * 0.34, ry * 0.34
        pts = [
            (-rx + cx, -ry), (rx - cx, -ry), (rx, -ry + cy), (rx, ry - cy),
            (rx - cx, ry), (-rx + cx, ry), (-rx, ry - cy), (-rx, -ry + cy),
        ]
        return bd.make_face(bd.Wire.make_polygon([bd.Vector(x, y, 0) for x, y in pts], close=True))
    if shape in ('hex', 'poly'):
        n = 6 if shape == 'hex' else max(3, min(12, int(sides)))
        pts = [(math.cos(i * 2 * math.pi / n) * rx, math.sin(i * 2 * math.pi / n) * ry) for i in range(n)]
        return bd.make_face(bd.Wire.make_polygon([bd.Vector(x, y, 0) for x, y in pts], close=True))
    if shape == 'rounded_rect':
        pts = []
        n = 24
        for i in range(n):
            a = i * 2 * math.pi / n
            c, s = math.cos(a), math.sin(a)
            r = (abs(c) ** 4 + abs(s) ** 4) ** (-0.25)
            pts.append((c * r * rx, s * r * ry))
        return bd.make_face(bd.Wire.make_polygon([bd.Vector(x, y, 0) for x, y in pts], close=True))
    if shape == 'airfoil':
        pts = []
        n = 28
        for i in range(n):
            a = i * 2 * math.pi / n
            c, s = math.cos(a), math.sin(a)
            u = (1.0 - c) * 0.5
            thick = (
                0.2969 * math.sqrt(max(u, 0.0))
                - 0.126 * u
                - 0.3516 * u * u
                + 0.2843 * u * u * u
                - 0.1015 * u * u * u * u
            ) * 5.0
            pts.append(((u - 0.4) * 2.0 * rx, (thick if s >= 0 else -thick) * ry))
        return bd.make_face(bd.Wire.make_polygon([bd.Vector(x, y, 0) for x, y in pts], close=True))
    # Default circle / oval
    if abs(rx - ry) < 1e-4:
        return bd.Face.make_surface(bd.Wire.make_circle(rx))
    return bd.make_face(bd.Wire.make_ellipse(rx, ry))


def _dedupe_2d(points: list[tuple[float, float]], eps: float = 1e-5) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for x, y in points:
        if not out or math.hypot(x - out[-1][0], y - out[-1][1]) > eps:
            out.append((x, y))
    if len(out) > 2 and math.hypot(out[0][0] - out[-1][0], out[0][1] - out[-1][1]) <= eps:
        out.pop()
    return out


def _apply_transform(bd: Any, shape: Any, node: dict[str, Any], scale: float) -> Any:
    rot = node.get('rot')
    if isinstance(rot, list) and len(rot) == 3:
        rx, ry, rz = (float(rot[0]), float(rot[1]), float(rot[2]))
        if abs(rx) > 1e-6:
            shape = shape.rotate(bd.Axis.X, rx)
        if abs(ry) > 1e-6:
            shape = shape.rotate(bd.Axis.Y, ry)
        if abs(rz) > 1e-6:
            shape = shape.rotate(bd.Axis.Z, rz)
    pos = node.get('pos')
    if isinstance(pos, list) and len(pos) == 3:
        shape = shape.move(bd.Location((float(pos[0]) * scale, float(pos[1]) * scale, float(pos[2]) * scale)))
    return shape


def _expand_symmetry(bd: Any, shape: Any, node: dict[str, Any]) -> Any:
    parts = [shape]
    repeat = node.get('repeat')
    if isinstance(repeat, dict):
        count = max(1, min(16, int(repeat.get('count', 1))))
        axis_name = str(repeat.get('axis', 'z')).lower()
        axis = bd.Axis.X if axis_name == 'x' else bd.Axis.Y if axis_name == 'y' else bd.Axis.Z
        for i in range(1, count):
            parts.append(shape.rotate(axis, 360.0 * i / count))
    mirror = node.get('mirror')
    if mirror in ('x', 'y', 'z'):
        plane = bd.Plane.YZ if mirror == 'x' else bd.Plane.XZ if mirror == 'y' else bd.Plane.XY
        mirrored = [bd.mirror(p, plane) for p in parts]
        parts.extend(mirrored)
    result = parts[0]
    for extra in parts[1:]:
        result = result + extra
    return result


def _build_revolve(bd: Any, node: dict[str, Any], scale: float) -> Any:
    raw = [(max(0.0, float(r)) * scale, float(z) * scale) for r, z in node['profile']]
    pts = _dedupe_2d(raw)
    if len(pts) < 2:
        raise ValueError('Revolve profile needs at least 2 distinct points')
    # Ensure closed polygon in XZ plane for solid revolution around Axis.Z.
    if len(pts) == 2:
        (r0, z0), (r1, z1) = pts
        pts = [(0.0, z0), (max(r0, 0.2), z0), (max(r1, 0.2), z1), (0.0, z1)]
    elif pts[0][0] > 0.05 and pts[-1][0] > 0.05 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) > 0.05:
        pts = [(0.0, pts[0][1])] + pts + [(0.0, pts[-1][1])]
    vecs = [bd.Vector(r, 0.0, z) for r, z in pts]
    face = bd.make_face(bd.Wire.make_polygon(vecs, close=True))
    arc = max(20.0, min(360.0, float(node.get('arcDeg', 360.0))))
    return bd.revolve(face, axis=bd.Axis.Z, revolution_arc=arc)


def _build_sweep(bd: Any, node: dict[str, Any], scale: float) -> Any:
    vecs = [bd.Vector(float(p[0]) * scale, float(p[1]) * scale, float(p[2]) * scale) for p in node['path']]
    if len(vecs) < 2:
        raise ValueError('Sweep path needs at least 2 points')
    smooth = bool(node.get('smooth', True)) and len(vecs) >= 3
    path_edge = bd.Edge.make_spline(vecs) if smooth else bd.Wire.make_polygon(vecs, close=False)
    r_start = max(float(node.get('rStart', 0.16)) * scale, 0.2)
    r_end = max(float(node.get('rEnd', r_start / scale)) * scale, 0.2)
    sec_shape = str(node.get('section', 'circle'))
    hollow = bool(node.get('hollow', False))

    def _plane_at(t: float) -> Any:
        pt = path_edge.position_at(t)
        tang = path_edge.tangent_at(t)
        return bd.Plane(origin=pt, z_dir=tang)

    def _sweep_segment(v0: Any, v1: Any, r0: float, r1: float) -> Any:
        edge = bd.Edge.make_line(v0, v1)
        ry_factor = 0.68 if sec_shape == 'oval' else 1.0
        tang = (v1 - v0).normalized()
        pl0 = bd.Plane(origin=v0, z_dir=tang)
        if abs(r0 - r1) < 1e-3:
            face0 = _section_face(bd, sec_shape, r0, r0 * ry_factor).moved(pl0.location)
            return bd.sweep(face0, path=edge)
        pl1 = bd.Plane(origin=v1, z_dir=tang)
        f0 = _section_face(bd, sec_shape, r0, r0 * ry_factor).moved(pl0.location)
        f1 = _section_face(bd, sec_shape, r1, r1 * ry_factor).moved(pl1.location)
        return bd.loft([f0, f1])

    def _sweep_polyline(rad_start: float, rad_end: float) -> Any:
        # Build each straight beam cleanly with slight overlap into interior vertices and
        # manifold corner joints so sharp multi-segment bends never produce zero-volume shells.
        seg_lengths = [(vecs[i + 1] - vecs[i]).length for i in range(len(vecs) - 1)]
        total_len = sum(seg_lengths) or 1.0
        parts = []
        acc = 0.0
        for i in range(len(vecs) - 1):
            a, b = vecs[i], vecs[i + 1]
            seg_len = seg_lengths[i]
            if seg_len < 1e-4:
                continue
            u0 = acc / total_len
            acc += seg_len
            u1 = acc / total_len
            r0 = rad_start + (rad_end - rad_start) * u0
            r1 = rad_start + (rad_end - rad_start) * u1
            d = (b - a).normalized()
            ext0 = min(r0 * 0.45, seg_len * 0.25) if i > 0 else 0.0
            ext1 = min(r1 * 0.45, seg_len * 0.25) if i + 1 < len(vecs) - 1 else 0.0
            parts.append(_sweep_segment(a - d * ext0, b + d * ext1, r0, r1))
            if i > 0:
                parts.append(bd.Solid.make_sphere(max(r0 * 0.98, 0.2)).move(bd.Location(a)))
        if not parts:
            raise ValueError('Sweep polyline has zero length')
        combined = parts[0]
        for extra in parts[1:]:
            combined = combined + extra
        return combined

    def _sweep_solid(rad_start: float, rad_end: float) -> Any:
        if not smooth and len(vecs) >= 3:
            return _sweep_polyline(rad_start, rad_end)
        ry_factor = 0.68 if sec_shape == 'oval' else 1.0
        if abs(rad_start - rad_end) < 1e-3:
            p0 = _plane_at(0.0)
            face0 = _section_face(bd, sec_shape, rad_start, rad_start * ry_factor).moved(p0.location)
            return bd.sweep(face0, path=path_edge)
        # Tapered sweep via multisection loft along sampled path stations
        n_steps = max(4, min(14, len(vecs) * 2))
        sections = []
        for i in range(n_steps + 1):
            u = i / n_steps
            rad = rad_start + (rad_end - rad_start) * u
            pl = _plane_at(u)
            sections.append(_section_face(bd, sec_shape, rad, rad * ry_factor).moved(pl.location))
        return bd.loft(sections)

    outer = _sweep_solid(r_start, r_end)
    if hollow:
        try:
            inner = _sweep_solid(r_start * 0.68, r_end * 0.68)
            return outer - inner
        except (RuntimeError, ValueError):
            # Narrow self-intersecting hollow tubes fall back to the solid outer sweep.
            return outer
    return outer


def _build_loft(bd: Any, node: dict[str, Any], scale: float) -> Any:
    sections = []
    for sec in node['sections']:
        face = _section_face(
            bd,
            str(sec.get('shape', 'circle')),
            float(sec.get('rx', 0.5)) * scale,
            float(sec.get('ry', sec.get('rx', 0.5))) * scale,
            int(sec.get('sides', 6)),
        )
        rot_deg = float(sec.get('rotDeg', 0.0))
        if abs(rot_deg) > 1e-5:
            face = face.rotate(bd.Axis.Z, rot_deg)
        face = face.move(bd.Location((
            float(sec.get('x', 0.0)) * scale,
            float(sec.get('y', 0.0)) * scale,
            float(sec.get('z', 0.0)) * scale,
        )))
        sections.append(face)
    return bd.loft(sections)


def _build_extrude(bd: Any, node: dict[str, Any], scale: float) -> Any:
    pts = _dedupe_2d([(float(p[0]) * scale, float(p[1]) * scale) for p in node['points']])
    if len(pts) < 3:
        raise ValueError('Extrude needs at least 3 distinct 2D points')
    depth = max(float(node.get('depth', 0.35)) * scale, 0.2)
    face = bd.make_face(bd.Wire.make_polygon([bd.Vector(x, y, 0.0) for x, y in pts], close=True))
    solid = bd.extrude(face, amount=depth).move(bd.Location((0.0, 0.0, -depth * 0.5)))
    axis = str(node.get('axis', 'z')).lower()
    if axis == 'y':
        solid = solid.rotate(bd.Axis.X, 90.0)
    elif axis == 'x':
        solid = solid.rotate(bd.Axis.Y, 90.0).rotate(bd.Axis.X, 90.0)
    return solid


def _build_node(bd: Any, node: dict[str, Any], scale: float) -> Any:
    op = node.get('op')
    if op == 'compose':
        solids = []
        cutouts = []
        for child in node.get('children', []):
            built = _build_node(bd, child, scale)
            if child.get('role') == 'cutout':
                cutouts.append(built)
            else:
                solids.append(built)
        if not solids:
            raise ValueError('Compose node has no solid children')
        combined = solids[0]
        for extra in solids[1:]:
            combined = combined + extra
        for cutter in cutouts:
            try:
                combined = combined - cutter
            except (RuntimeError, ValueError):
                # Keep the base solid when a preview cutout misses or is tangent to the host solid.
                pass
        combined = _apply_transform(bd, combined, node, scale)
        return _expand_symmetry(bd, combined, node)

    if op == 'revolve':
        shape = _build_revolve(bd, node, scale)
    elif op == 'sweep':
        shape = _build_sweep(bd, node, scale)
    elif op == 'loft':
        shape = _build_loft(bd, node, scale)
    elif op == 'extrude':
        shape = _build_extrude(bd, node, scale)
    else:
        raise ValueError(f'Unsupported shape op: {op}')

    shape = _apply_transform(bd, shape, node, scale)
    return _expand_symmetry(bd, shape, node)


def _mount_plane(bd: Any, mount: dict[str, Any]) -> Any | None:
    """Build the right-handed surface Plane matching viewer/ribbon/placement.js (X=-u, Y=+normal, Z=+v)."""
    if not isinstance(mount, dict):
        return None
    surf = mount.get('mountSurface') if isinstance(mount.get('mountSurface'), dict) else mount
    origin = mount.get('anchorMm') or surf.get('centerMm')
    normal = mount.get('normal') or surf.get('normal')
    u_axis = mount.get('uAxis') or surf.get('uAxis')
    v_axis = mount.get('vAxis') or surf.get('vAxis')
    if not (isinstance(origin, list) and len(origin) == 3 and isinstance(normal, list) and len(normal) == 3):
        return None
    n = bd.Vector(float(normal[0]), float(normal[1]), float(normal[2])).normalized()
    if isinstance(u_axis, list) and len(u_axis) == 3 and isinstance(v_axis, list) and len(v_axis) == 3:
        u = bd.Vector(float(u_axis[0]), float(u_axis[1]), float(u_axis[2])).normalized()
        v = bd.Vector(float(v_axis[0]), float(v_axis[1]), float(v_axis[2])).normalized()
        bx = -u
        bz = bx.cross(n).normalized()
        if bz.dot(v) < 0:
            bx = -bx
            bz = -bz
    else:
        up = bd.Vector(0.0, 0.0, 1.0) if abs(n.Z) < 0.85 else bd.Vector(1.0, 0.0, 0.0)
        bx = n.cross(up).normalized()
        bz = bx.cross(n).normalized()
    return bd.Plane(origin=bd.Vector(float(origin[0]), float(origin[1]), float(origin[2])), x_dir=bx, z_dir=bz)


def place_on_mount(shape: Any, mount: dict[str, Any]) -> Any:
    """Transform a mount-local ``mount_mm`` solid onto the model's rigid mounting surface."""
    import build123d as bd

    plane = _mount_plane(bd, mount)
    if plane is None:
        return shape
    return shape.moved(plane.location)


def build(
    ops: dict[str, Any],
    size_mm: float = 40.0,
    label: str | None = None,
    mount: dict[str, Any] | None = None,
) -> Any:
    """Build an exact build123d Solid from a canonical shape-ribbon op tree.

    Args:
        ops: Expanded op tree from ``meshState.shapeRibbon`` (``card.ops``).
        size_mm: Target longest bounding-box dimension in millimetres for unit-space ops (default 40 mm).
            Ignored when ``ops['space'] == 'mount_mm'``, which already carries exact millimetres.
        label: Optional part label assigned to the returned shape.
        mount: Optional ``confirmedPlacement`` / ``selectedPlacement`` dictionary. When supplied for a
            ``mount_mm`` op tree, places the solid directly onto that mounting surface in model coordinates.

    Returns:
        A build123d Shape/Solid in millimetres, Z up.
    """
    import build123d as bd

    if not isinstance(ops, dict) or 'op' not in ops:
        raise ValueError('Pass a canonical op tree dictionary with an "op" field')
    if ops.get('space') in ('mount_mm', 'model_mm'):
        built = _build_node(bd, ops, 1.0)
        if ops.get('space') == 'mount_mm' and mount is not None:
            built = place_on_mount(built, mount)
        if label:
            built.label = label
        return built

    unit_scale = 20.0
    raw = _build_node(bd, ops, unit_scale)
    bbox = raw.bounding_box()
    longest = max(bbox.size.X, bbox.size.Y, bbox.size.Z, 1e-3)
    factor = max(float(size_mm), 1.0) / longest
    scaled = raw.scale(factor)
    sb = scaled.bounding_box()
    # Center XY and rest bottom on Z=0 for predictable CAD placement.
    cx = (sb.min.X + sb.max.X) * 0.5
    cy = (sb.min.Y + sb.max.Y) * 0.5
    placed = scaled.move(bd.Location((-cx, -cy, -sb.min.Z)))
    if label:
        placed.label = label
    return placed

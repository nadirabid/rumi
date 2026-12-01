"""Regression tests for cad/rumi_shapes.py build123d B-Rep builder."""

from __future__ import annotations

import pathlib
import runpy
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHAPES = runpy.run_path(str(ROOT / 'cad' / 'rumi_shapes.py'))
build = SHAPES['build']


def _assert_solid_size(ops: dict, expected_mm: float = 40.0) -> None:
    part = build(ops, size_mm=expected_mm, label='test_part')
    bb = part.bounding_box()
    longest = max(bb.size.X, bb.size.Y, bb.size.Z)
    assert abs(longest - expected_mm) < 0.5, f'Expected longest={expected_mm}, got {longest}'
    assert abs(bb.min.Z) < 0.2, f'Expected Z bottom on plate (~0), got {bb.min.Z}'
    assert part.label == 'test_part'


def main() -> None:
    # 1. Revolve (blunt dome)
    _assert_solid_size({
        'op': 'revolve',
        'profile': [[0.01, 0.0], [0.8, 0.0], [0.7, 0.4], [0.3, 0.72], [0.01, 0.8]],
        'arcDeg': 360,
    }, 36.0)

    # 2. Sweep (chamfered arch handle + hollow curved pipe)
    _assert_solid_size({
        'op': 'sweep',
        'path': [[0.0, 0.0, -0.7], [0.0, -0.65, -0.35], [0.0, -0.75, 0.0], [0.0, -0.65, 0.35], [0.0, 0.0, 0.7]],
        'rStart': 0.14,
        'rEnd': 0.14,
        'section': 'oct',
    }, 45.0)
    _assert_solid_size({
        'op': 'sweep',
        'path': [[0.0, 0.0, -0.8], [0.0, -0.35, 0.0], [0.0, 0.0, 0.8]],
        'rStart': 0.22,
        'rEnd': 0.14,
        'section': 'circle',
        'hollow': True,
    }, 50.0)

    # 3. Loft (swept airfoil wing)
    _assert_solid_size({
        'op': 'loft',
        'sections': [
            {'z': -0.8, 'shape': 'airfoil', 'rx': 0.7, 'ry': 0.24},
            {'z': 0.8, 'shape': 'airfoil', 'rx': 0.32, 'ry': 0.12, 'x': 0.25},
        ],
    }, 60.0)

    # 4. Extrude (star badge)
    _assert_solid_size({
        'op': 'extrude',
        'points': [[-0.6, -0.5], [0.6, -0.5], [0.75, 0.2], [0.0, 0.8], [-0.75, 0.2]],
        'depth': 0.28,
        'axis': 'y',
    }, 30.0)

    # 5. Compose with mirror + radial repeat + cutout
    _assert_solid_size({
        'op': 'compose',
        'children': [
            {'op': 'extrude', 'points': [[-0.7, -0.4], [0.7, -0.4], [0.7, 0.4], [-0.7, 0.4]], 'depth': 0.35},
            {'op': 'extrude', 'points': [[-0.2, -0.2], [0.2, -0.2], [0.2, 0.2], [-0.2, 0.2]], 'depth': 0.5, 'role': 'cutout'},
            {'op': 'sweep', 'path': [[0.5, 0.0, 0.1], [0.65, -0.35, 0.45]], 'rStart': 0.12, 'rEnd': 0.05, 'mirror': 'x'},
        ],
    }, 48.0)

    # 6. Exact mount_mm exoskeleton cage with sharp smooth=False polyline sweeps placed onto a wall mount.
    exo_ops = {
        'op': 'compose',
        'space': 'mount_mm',
        'children': [
            {
                'op': 'sweep',
                'path': [[27.0, 0.0, 10.0], [27.0, 46.0, 10.0], [27.0, 46.0, -10.0], [27.0, 0.0, -10.0]],
                'rStart': 2.0,
                'rEnd': 2.0,
                'section': 'oct',
                'smooth': False,
                'mirror': 'x',
            },
            {
                'op': 'sweep',
                'path': [[-27.0, 46.0, 10.0], [27.0, 46.0, 10.0]],
                'rStart': 2.0,
                'rEnd': 2.0,
                'section': 'oct',
                'smooth': False,
            },
            {
                'op': 'sweep',
                'path': [[-27.0, 46.0, -10.0], [27.0, 46.0, -10.0]],
                'rStart': 2.0,
                'rEnd': 2.0,
                'section': 'oct',
                'smooth': False,
            },
        ],
    }
    wall_mount = {
        'anchorMm': [0.0, -30.0, 32.0],
        'normal': [0.0, -1.0, 0.0],
        'uAxis': [1.0, 0.0, 0.0],
        'vAxis': [0.0, 0.0, 1.0],
    }
    exo = build(exo_ops, label='front_exo', mount=wall_mount)
    assert exo.label == 'front_exo'
    assert exo.volume > 1000.0, f'Expected positive manifold volume for exoskeleton cage, got {exo.volume}'
    eb = exo.bounding_box()
    assert abs(eb.size.X - 58.0) < 1.0, f'Expected X span ~58 mm, got {eb.size.X}'
    assert abs(eb.max.Y - (-30.0)) < 1.5, f'Expected wall root flush at y=-30, got {eb.max.Y}'
    assert abs(eb.min.Y - (-78.0)) < 1.5, f'Expected forward reach to y=-78, got {eb.min.Y}'
    assert abs(eb.max.Z - 44.0) < 1.5 and abs(eb.min.Z - 20.0) < 1.5, f'Expected Z in [20, 44], got [{eb.min.Z}, {eb.max.Z}]'

    # 7. Direct model_mm coordinates build 1:1 in model-local space without any mount transform or recentering.
    model_mm_ops = {
        'op': 'compose',
        'space': 'model_mm',
        'children': [
            {
                'op': 'sweep',
                'path': [[24.0, -30.0, 22.0], [24.0, -72.0, 22.0], [24.0, -72.0, 40.0], [24.0, -30.0, 40.0]],
                'rStart': 2.0,
                'rEnd': 2.0,
                'section': 'rect',
                'smooth': False,
                'mirror': 'x',
            },
        ],
    }
    model_part = build(model_mm_ops, label='model_mm_cage')
    assert model_part.label == 'model_mm_cage'
    assert model_part.volume > 800.0
    mb = model_part.bounding_box()
    assert abs(mb.min.Y - (-74.0)) < 1.5 and abs(mb.max.Y - (-30.0)) < 1.5, f'Unexpected model_mm Y bounds: [{mb.min.Y}, {mb.max.Y}]'
    assert abs(mb.min.Z - 20.0) < 1.5 and abs(mb.max.Z - 42.0) < 1.5, f'Unexpected model_mm Z bounds: [{mb.min.Z}, {mb.max.Z}]'

    # 8. Invalid ops must raise ValueError cleanly.
    for bad in [{}, {'op': 'unknown'}, {'op': 'revolve', 'profile': [[0.5, 0.0]]}, {'op': 'compose', 'children': []}]:
        try:
            build(bad)
        except ValueError:
            pass
        else:
            raise AssertionError(f'Expected ValueError for invalid op: {bad}')

    print('cad-shapes.py: all assertions passed')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(f'cad-shapes.py FAILED: {exc}', file=sys.stderr)
        raise

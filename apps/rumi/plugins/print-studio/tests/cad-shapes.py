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

    # 6. Invalid ops must raise ValueError cleanly.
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

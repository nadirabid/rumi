"""Generate a quick-print snap-fit feel calibration plate for Bambu H2D (default PLA).

Builds 3 keyed bearing-snap pairs (Easy / Medium / Firm at 14 mm hub diameter) and
3 figurine ball-socket pairs (12 mm ball, Easy / Medium / Firm) with 1/2/3 rim notches
so you can click them by hand after printing and verify the feel on your printer.

Usage:
  cad-python snap_calibration_plate.py [output_dir] [PLA|PETG]
"""
from __future__ import annotations

import runpy
import sys
import types
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def _add_notches(K, part, count: int, origin, axis_dir, notch_dir):
    """Carve `count` small identification notches along a flat edge."""
    world = K.frame(origin, axis_dir, notch_dir)
    for i in range(count):
        y = (i - (count - 1) / 2.0) * 2.6
        n = K.box('_notch', (2.0, 1.2, 4.0), (0.0, y, 0.0))
        K.cut(part, K.place(n, world))


def build_calibration_plate(output_dir: str | Path, material: str = 'PLA') -> dict:
    """Build and publish the snap-fit calibration coupon assembly to `output_dir`."""
    K = types.SimpleNamespace(**runpy.run_path(str(_HERE / 'rumi_joints.py')))
    K.start(material=material)

    # Shared carrier bar holding 3 bearing housings (left) and 3 ball sockets (right).
    base = K.box2('CalibBar', (-82, -16, 0), (82, 16, 10))
    joints = []

    # 3 keyed bearing-snap test stations (14 mm hub, matching typical toy steering/axle shafts).
    for idx, (label, barb) in enumerate([('Easy', 0.50), ('Med', 0.60), ('Firm', 0.72)]):
        x = -62.0 + idx * 28.0
        rotor = K.box2(f'Knob{label}', (x - 8, -8, 12.85), (x + 8, 8, 18.85))
        res = K.bearing(
            base, rotor, (x, 0, 5.0), '+Z',
            hub_diameter=14.0, housing_thickness=10.0, clearance=0.32, radial_clearance=0.32,
            barb=barb, control=f'Snap {label}', name=f'Bearing{label}', cap_name=f'Cap{label}',
        )
        _add_notches(K, res.cap, idx + 1, (x, 10.5, -2.5), '+Z', '+Y')
        _add_notches(K, rotor, idx + 1, (x, 8.0, 16.0), '+Z', '+Y')
        joints.append(res)

    # 3 figurine ball-socket test stations (12 mm ball, Easy / Med / Firm grip).
    for idx, (label, grip) in enumerate([('Easy', 0.40), ('Med', 0.50), ('Firm', 0.60)]):
        x = 24.0 + idx * 22.0
        pedestal = K.cylinder('_ped', 8.5, 4.0, (x, 0, 10.5))
        K.join(base, pedestal)
        stem = K.box2(f'Ball{label}', (x - 6, -6, 26.5), (x + 6, 6, 33.5))
        res = K.ball_socket(
            base, stem, (x, 0, 14.0), '+Z',
            ball_diameter=12.0, stem_diameter=5.0, stem_length=14.0, grip=grip,
            limits=(-20, 20), control=f'Ball {label}', name=f'BallJoint{label}',
        )
        _add_notches(K, stem, idx + 1, (x, 6.0, 30.0), '+Z', '+Y')
        joints.append(res)

    return K.publish(Path(output_dir), root=base, joints=joints, mode='separate', check=False)


if __name__ == '__main__':
    out = sys.argv[1] if len(sys.argv) > 1 else 'models/snap_calibration_plate'
    mat = sys.argv[2] if len(sys.argv) > 2 else 'PLA'
    receipt = build_calibration_plate(out, material=mat)
    print(f'Published {mat} snap calibration plate: {receipt["preview"]}')

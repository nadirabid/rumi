"""Generic printer, material, and snap-fit mechanics model shared by CAD recipes and validation.

Mirrors `printer/profile.js` so `cad/rumi_joints.py`, `cad/joints/*.py`, and `cad/validate.py`
share one source of truth for Bambu H2D tolerances, PLA/PETG/TPU mechanical limits, and
kid/adult-friendly hand-assembly forces.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

DEFAULT_PRINTER_ID = 'bambu-h2d'
DEFAULT_MATERIAL_ID = 'PLA'

PRINTER_PROFILES: dict[str, dict[str, Any]] = {
    'bambu-h2d': {
        'id': 'bambu-h2d',
        'name': 'Bambu Lab H2D',
        'nozzleMm': 0.4,
        'layerHeightMm': 0.2,
        'xyToleranceMm': 0.15,
        'minWallPerimeters': 3,
        'buildVolumeMm': {'x': 300.0, 'y': 320.0, 'z': 320.0},
    },
}

MATERIAL_PROFILES: dict[str, dict[str, Any]] = {
    'PLA': {
        'id': 'PLA',
        'youngsModulusMpa': 2400.0,
        'poissonRatio': 0.35,
        'maxStrain': 0.02,
        'friction': 0.25,
        'minMovingClearanceMm': 0.32,
        'slotMarginMm': 0.5,
    },
    'PETG': {
        'id': 'PETG',
        'youngsModulusMpa': 1700.0,
        'poissonRatio': 0.37,
        'maxStrain': 0.035,
        'friction': 0.25,
        'minMovingClearanceMm': 0.35,
        'slotMarginMm': 0.55,
    },
    'TPU': {
        'id': 'TPU',
        'youngsModulusMpa': 45.0,
        'poissonRatio': 0.45,
        'maxStrain': 0.20,
        'friction': 0.50,
        'minMovingClearanceMm': 0.30,
        'slotMarginMm': 0.40,
    },
}

DEFAULT_ASSEMBLY_LIMITS: dict[str, float] = {
    'targetSnapForceN': 20.0,
    'maxSnapForceN': 35.0,
}


def resolve_profile(
    profile: dict[str, Any] | str | None = None,
    *,
    printer: str | None = None,
    material: str | None = None,
    nozzle_mm: float | None = None,
    target_snap_force_n: float | None = None,
    max_snap_force_n: float | None = None,
) -> dict[str, Any]:
    """Normalize a full profile dict, material name, or partial override into a v1 print profile."""
    if isinstance(profile, str):
        material = profile
        profile = None

    raw = profile if isinstance(profile, dict) else {}
    raw_printer = raw.get('printer') if isinstance(raw.get('printer'), dict) else {}
    raw_material = raw.get('material') if isinstance(raw.get('material'), dict) else {}
    raw_assembly = raw.get('assembly') if isinstance(raw.get('assembly'), dict) else {}

    printer_id = printer or (raw.get('printer') if isinstance(raw.get('printer'), str) else raw_printer.get('id')) or DEFAULT_PRINTER_ID
    if printer_id not in PRINTER_PROFILES:
        raise ValueError(f'Unknown printer profile {printer_id!r}; supported: {", ".join(PRINTER_PROFILES)}')

    mat_raw = material or (raw.get('material') if isinstance(raw.get('material'), str) else raw_material.get('id')) or DEFAULT_MATERIAL_ID
    material_id = str(mat_raw).upper()
    if material_id not in MATERIAL_PROFILES:
        raise ValueError(f'Unknown material profile {mat_raw!r}; supported: {", ".join(MATERIAL_PROFILES)}')

    resolved_printer = dict(PRINTER_PROFILES[printer_id])
    resolved_printer['buildVolumeMm'] = dict(PRINTER_PROFILES[printer_id]['buildVolumeMm'])
    for key in ('nozzleMm', 'layerHeightMm', 'xyToleranceMm', 'minWallPerimeters'):
        if key in raw_printer and raw_printer[key] is not None:
            resolved_printer[key] = float(raw_printer[key])
    if nozzle_mm is not None:
        resolved_printer['nozzleMm'] = float(nozzle_mm)
    elif 'nozzleMm' in raw and raw['nozzleMm'] is not None:
        resolved_printer['nozzleMm'] = float(raw['nozzleMm'])

    resolved_material = dict(MATERIAL_PROFILES[material_id])
    raw_mat_id = str(raw_material.get('id', '')).upper() if raw_material.get('id') else None
    if raw_mat_id is None or raw_mat_id == material_id:
        for key in ('youngsModulusMpa', 'poissonRatio', 'maxStrain', 'friction', 'minMovingClearanceMm', 'slotMarginMm'):
            if key in raw_material and raw_material[key] is not None:
                resolved_material[key] = float(raw_material[key])

    resolved_assembly = dict(DEFAULT_ASSEMBLY_LIMITS)
    for key in ('targetSnapForceN', 'maxSnapForceN'):
        if key in raw_assembly and raw_assembly[key] is not None:
            resolved_assembly[key] = float(raw_assembly[key])
        elif key in raw and raw[key] is not None:
            resolved_assembly[key] = float(raw[key])
    if target_snap_force_n is not None:
        resolved_assembly['targetSnapForceN'] = float(target_snap_force_n)
    if max_snap_force_n is not None:
        resolved_assembly['maxSnapForceN'] = float(max_snap_force_n)
    resolved_assembly['maxSnapForceN'] = max(resolved_assembly['targetSnapForceN'], resolved_assembly['maxSnapForceN'])

    return {
        'version': 1,
        'printer': resolved_printer,
        'material': resolved_material,
        'assembly': resolved_assembly,
    }


def load_project_profile(start_dir: str | Path | None = None) -> dict[str, Any]:
    """Read `.rumi/print-checks.json` from `start_dir` or its ancestors when present."""
    base = Path(start_dir).resolve() if start_dir is not None else Path.cwd().resolve()
    for parent in (base, *base.parents):
        checks_file = parent / '.rumi' / 'print-checks.json'
        if checks_file.is_file():
            try:
                data = json.loads(checks_file.read_text(encoding='utf-8'))
                if isinstance(data, dict) and isinstance(data.get('profile'), dict):
                    return resolve_profile(data['profile'])
            except (OSError, ValueError, TypeError):
                break
    return resolve_profile()


def min_snap_wall_mm(profile: dict[str, Any] | None = None) -> float:
    """Minimum reliable FDM flexure wall thickness in mm (e.g. 3 * 0.4 = 1.2 mm)."""
    prof = resolve_profile(profile)
    return round(float(prof['printer']['nozzleMm']) * float(prof['printer']['minWallPerimeters']), 4)


def _ramp_factor(lead_angle_deg: float, friction: float) -> float:
    """Force multiplier converting normal prong deflection force to axial insertion force."""
    alpha = math.radians(max(5.0, min(75.0, float(lead_angle_deg))))
    tan_a = math.tan(alpha)
    denom = max(0.15, 1.0 - friction * tan_a)
    return (tan_a + friction) / denom


def cantilever_metrics(
    length_mm: float,
    thickness_mm: float,
    width_mm: float,
    deflection_mm: float,
    *,
    lead_angle_deg: float = 28.0,
    prongs: int = 1,
    tapered: bool = False,
    slot_width_mm: float | None = None,
    profile: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute outer-fiber bending strain, deflection force, insertion force, and FDM margins for a cantilever snap."""
    prof = resolve_profile(profile)
    L = max(1e-4, float(length_mm))
    h = max(1e-4, float(thickness_mm))
    b = max(1e-4, float(width_mm))
    y = max(0.0, float(deflection_mm))
    n = max(1, int(prongs))

    E = float(prof['material']['youngsModulusMpa'])
    nu = float(prof['material']['poissonRatio'])
    mu = float(prof['material']['friction'])
    G = E / (2.0 * (1.0 + nu))

    # Bending + Timoshenko shear compliance per prong (N/mm^-1 -> mm/N).
    taper_strain_coeff = 1.09 if tapered else 1.5
    taper_stiff_coeff = 0.65 if tapered else 1.0
    strain = taper_strain_coeff * y * h / (L * L)
    bending_compliance = (4.0 * (L ** 3)) / (taper_stiff_coeff * E * b * (h ** 3))
    shear_compliance = (1.2 * L) / (G * b * h)
    deflect_force_n = y / (bending_compliance + shear_compliance)
    insert_force_n = n * deflect_force_n * _ramp_factor(lead_angle_deg, mu)

    min_wall = min_snap_wall_mm(prof)
    slot_margin = float(prof['material']['slotMarginMm'])
    slot_clearance_mm = None
    slot_ok = True
    if slot_width_mm is not None:
        required_slot = (2.0 * y if n >= 2 else y) + slot_margin
        slot_clearance_mm = float(slot_width_mm) - (2.0 * y if n >= 2 else y)
        slot_ok = float(slot_width_mm) >= required_slot - 1e-6

    return {
        'strain': round(strain, 5),
        'maxStrain': float(prof['material']['maxStrain']),
        'deflectForcePerProngN': round(deflect_force_n, 2),
        'insertForceN': round(insert_force_n, 2),
        'targetSnapForceN': float(prof['assembly']['targetSnapForceN']),
        'maxSnapForceN': float(prof['assembly']['maxSnapForceN']),
        'minWallMm': min_wall,
        'wallOk': h >= min_wall - 0.05,
        'slotClearanceMm': round(slot_clearance_mm, 3) if slot_clearance_mm is not None else None,
        'slotMarginMm': slot_margin,
        'slotOk': slot_ok,
        'strainOk': strain <= float(prof['material']['maxStrain']) + 1e-9,
        'forceOk': insert_force_n <= float(prof['assembly']['maxSnapForceN']) + 1e-6,
    }


def curved_clip_metrics(
    radius_mm: float,
    wall_mm: float,
    width_mm: float,
    deflection_mm: float,
    *,
    wrap_deg: float = 220.0,
    lead_angle_deg: float = 30.0,
    prongs: int = 2,
    effective_length_mm: float | None = None,
    profile: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute strain and insertion force for a curved C-clip or slotted socket petal."""
    prof = resolve_profile(profile)
    r = max(1.0, float(radius_mm))
    h = max(1e-4, float(wall_mm))
    b = max(1e-4, float(width_mm))
    y = max(0.0, float(deflection_mm))
    n = max(1, int(prongs))

    # Effective cantilever arc length of each flexing arm/petal.
    r_mid = r + h * 0.5
    if effective_length_mm is not None:
        L = max(1e-4, float(effective_length_mm))
    else:
        half_arc_rad = math.radians(max(45.0, min(160.0, float(wrap_deg) * 0.5)))
        L = r_mid * half_arc_rad

    # Curved-beam inner-fiber stress concentration factor (Winkler-Bach approximation).
    k_curve = 1.0 + h / (2.0 * r_mid)
    base = cantilever_metrics(
        L, h, b, y,
        lead_angle_deg=lead_angle_deg,
        prongs=n,
        tapered=False,
        slot_width_mm=None,
        profile=prof,
    )
    curved_strain = base['strain'] * k_curve
    base['strain'] = round(curved_strain, 5)
    base['strainOk'] = curved_strain <= float(prof['material']['maxStrain']) + 1e-9
    base['effectiveLengthMm'] = round(L, 3)
    return base


def solve_cantilever_snap(
    *,
    width_mm: float,
    max_length_mm: float,
    min_length_mm: float = 4.0,
    max_thickness_mm: float = 2.4,
    barb_mm: float | None = None,
    min_barb_mm: float = 0.45,
    max_barb_mm: float = 0.95,
    prongs: int = 2,
    lead_angle_deg: float = 26.0,
    tapered: bool = False,
    max_slot_width_mm: float | None = None,
    slot_outer_span_mm: float | None = None,
    profile: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Dynamically solve cantilever snap dimensions `(thicknessMm, lengthMm, barbMm, slotWidthMm)` for the active profile.

    Prefers comfortable thumb-force insertion (`<= targetSnapForceN`) and elastic strain (`<= maxStrain`)
    with printable walls (`>= minWallMm`) and non-bottoming slot width (`>= 2*barb + slotMarginMm`).
    """
    prof = resolve_profile(profile)
    min_wall = min_snap_wall_mm(prof)
    max_h = max(min_wall, float(max_thickness_mm))
    max_L = float(max_length_mm)
    min_L = min(max_L, float(min_length_mm))
    max_strain = float(prof['material']['maxStrain'])
    target_f = float(prof['assembly']['targetSnapForceN'])
    max_f = float(prof['assembly']['maxSnapForceN'])
    slot_margin = float(prof['material']['slotMarginMm'])
    mat_id = prof['material']['id']

    # Candidate barbs: explicit value when requested, otherwise material-appropriate progression (firm -> easy).
    if barb_mm is not None:
        barb_candidates = [float(barb_mm)]
    else:
        preferred = 0.60 if mat_id == 'PLA' else (0.75 if mat_id == 'PETG' else 0.90)
        barb_candidates = sorted(
            {
                round(max(min_barb_mm, min(max_barb_mm, val)), 3)
                for val in (preferred, preferred * 0.85, min_barb_mm, max_barb_mm * 0.7)
            },
            reverse=True,
        )

    # Candidate wall thicknesses from sturdy printable down to minimum wall.
    h_steps = [round(min_wall + (max_h - min_wall) * i / 8.0, 3) for i in range(9)]
    h_candidates = sorted({h for h in h_steps if min_wall <= h <= max_h})

    best_target: dict[str, Any] | None = None
    best_within_max: dict[str, Any] | None = None
    best_infeasible: dict[str, Any] | None = None

    for y in barb_candidates:
        req_slot = (2.0 * y if prongs >= 2 else y) + slot_margin
        for h in h_candidates:
            if slot_outer_span_mm is not None:
                slot_w = float(slot_outer_span_mm) - (2.0 * h if prongs >= 2 else h)
                if slot_w < req_slot - 1e-6:
                    continue
                if max_slot_width_mm is not None:
                    slot_w = min(slot_w, float(max_slot_width_mm))
            else:
                slot_w = req_slot if max_slot_width_mm is None else min(float(max_slot_width_mm), req_slot)
                if slot_w < req_slot - 1e-6:
                    continue

            # Compute exact length needed for strain and sweep up to max_L to bring force under target.
            coeff = 1.09 if tapered else 1.5
            need_L_strain = math.sqrt(coeff * y * h / max_strain)
            test_lengths = sorted({
                round(L, 3)
                for L in (
                    max(min_L, min(max_L, need_L_strain)),
                    max(min_L, min(max_L, need_L_strain * 1.15)),
                    max(min_L, min(max_L, (need_L_strain + max_L) * 0.5)),
                    max_L,
                )
            })
            for L in test_lengths:
                m = cantilever_metrics(
                    L, h, width_mm, y,
                    lead_angle_deg=lead_angle_deg,
                    prongs=prongs,
                    tapered=tapered,
                    slot_width_mm=slot_w,
                    profile=prof,
                )
                cand = {
                    'feasible': bool(m['strainOk'] and m['forceOk'] and m['slotOk'] and m['wallOk']),
                    'thicknessMm': round(h, 3),
                    'lengthMm': round(L, 3),
                    'barbMm': round(y, 3),
                    'slotWidthMm': round(slot_w, 3),
                    'leadAngleDeg': round(float(lead_angle_deg), 2),
                    'metrics': m,
                }
                if cand['feasible']:
                    # Prefer meeting comfortable target force with shortest clean slot and solid wall.
                    if m['insertForceN'] <= target_f + 1e-6:
                        if best_target is None or (
                            cand['barbMm'] > best_target['barbMm'] + 1e-4
                            or (abs(cand['barbMm'] - best_target['barbMm']) <= 1e-4 and cand['thicknessMm'] > best_target['thicknessMm'] + 1e-4)
                            or (
                                abs(cand['barbMm'] - best_target['barbMm']) <= 1e-4
                                and abs(cand['thicknessMm'] - best_target['thicknessMm']) <= 1e-4
                                and cand['lengthMm'] < best_target['lengthMm']
                            )
                        ):
                            best_target = cand
                    elif best_within_max is None or m['insertForceN'] < best_within_max['metrics']['insertForceN']:
                        best_within_max = cand
                else:
                    score = (m['strain'] / max_strain) + (m['insertForceN'] / max_f)
                    if best_infeasible is None or score < best_infeasible['_score']:
                        cand['_score'] = score
                        best_infeasible = cand

    if best_target is not None:
        return best_target
    if best_within_max is not None:
        return best_within_max

    # Compute actionable minimum length required at min_wall for the smallest candidate barb.
    y_min = min(barb_candidates)
    coeff = 1.09 if tapered else 1.5
    min_need_L = math.sqrt(coeff * y_min * min_wall / max_strain)
    min_need_span = (2.0 * min_wall + 2.0 * y_min + slot_margin) if prongs >= 2 else (min_wall + y_min + slot_margin)
    if best_infeasible is not None:
        best_infeasible.pop('_score', None)
    return {
        'feasible': False,
        'minRequiredLengthMm': round(min_need_L, 2),
        'minRequiredSpanMm': round(min_need_span, 2),
        'reason': (
            f'{mat_id} snap requires cantilever length >= {min_need_L:.1f} mm '
            f'and outer span >= {min_need_span:.1f} mm for barb {y_min:.2f} mm '
            f'(have length {max_L:.1f} mm). Increase length/diameter, switch material to PETG, '
            'or use a zero-flex retainer (bayonet, pin_hinge, or bolt_nut).'
        ),
        'bestAttempt': best_infeasible,
    }


def evaluate_snap_flexure(
    flexure: dict[str, Any],
    *,
    profile: dict[str, Any] | None = None,
    scale: float = 1.0,
    part_rotation_mat: Any = None,
) -> dict[str, Any]:
    """Evaluate one serialized `rumi:snapFlexures` record at baked `scale` and optional print orientation."""
    prof = resolve_profile(profile)
    s = float(scale)
    kind = flexure.get('kind', 'cantilever')
    lead = float(flexure.get('leadAngleDeg', 28.0))
    prongs = int(flexure.get('prongs', 1))
    deflection = float(flexure['deflectionMm']) * s
    width = float(flexure['widthMm']) * s

    if kind == 'curved':
        wall = float(flexure['wallMm']) * s
        radius = float(flexure['radiusMm']) * s
        eff_len = float(flexure['effectiveLengthMm']) * s if flexure.get('effectiveLengthMm') is not None else None
        metrics = curved_clip_metrics(
            radius, wall, width, deflection,
            wrap_deg=float(flexure.get('wrapDeg', 220.0)),
            lead_angle_deg=lead,
            prongs=prongs,
            effective_length_mm=eff_len,
            profile=prof,
        )
        thickness = wall
    else:
        length = float(flexure['lengthMm']) * s
        thickness = float(flexure['thicknessMm']) * s
        slot_w = float(flexure['slotWidthMm']) * s if flexure.get('slotWidthMm') is not None else None
        metrics = cantilever_metrics(
            length, thickness, width, deflection,
            lead_angle_deg=lead,
            prongs=prongs,
            tapered=bool(flexure.get('tapered', False)),
            slot_width_mm=slot_w,
            profile=prof,
        )

    # Check whether the cantilever flexing axis aligns with print Z (tension across weak FDM layer lines).
    layer_shear = False
    cant_axis = flexure.get('cantileverAxis')
    if part_rotation_mat is not None and isinstance(cant_axis, (list, tuple)) and len(cant_axis) == 3:
        ax_len = math.sqrt(cant_axis[0] ** 2 + cant_axis[1] ** 2 + cant_axis[2] ** 2)
        if ax_len > 1e-6:
            ux, uy, uz = cant_axis[0] / ax_len, cant_axis[1] / ax_len, cant_axis[2] / ax_len
            rz = (
                float(part_rotation_mat[2][0]) * ux
                + float(part_rotation_mat[2][1]) * uy
                + float(part_rotation_mat[2][2]) * uz
            )
            layer_shear = abs(rz) > 0.72

    max_strain = float(prof['material']['maxStrain'])
    max_force = float(prof['assembly']['maxSnapForceN'])
    target_force = float(prof['assembly']['targetSnapForceN'])

    issues: list[dict[str, Any]] = []
    if metrics['strain'] > max_strain * 1.5 + 1e-9:
        issues.append({'code': 'snap_strain_exceeded', 'severity': 'error'})
    elif metrics['strain'] > max_strain + 1e-9:
        issues.append({'code': 'snap_strain_exceeded', 'severity': 'warning'})

    if metrics['insertForceN'] > max_force + 1e-6:
        issues.append({'code': 'snap_force_too_high', 'severity': 'error'})
    elif metrics['insertForceN'] > target_force + 1e-6:
        issues.append({'code': 'snap_force_too_high', 'severity': 'warning'})

    if not metrics['slotOk']:
        issues.append({'code': 'snap_slot_bottom_out', 'severity': 'error'})
    if not metrics['wallOk']:
        issues.append({'code': 'snap_wall_too_thin', 'severity': 'error'})
    if layer_shear:
        issues.append({'code': 'snap_layer_line_shear', 'severity': 'warning'})

    return {
        'part': flexure.get('part'),
        'mate': flexure.get('mate'),
        'recipe': flexure.get('recipe'),
        'kind': kind,
        'material': prof['material']['id'],
        'printer': prof['printer']['id'],
        'thicknessMm': round(thickness, 3),
        'deflectionMm': round(deflection, 3),
        'metrics': metrics,
        'layerLineShear': layer_shear,
        'issues': issues,
    }

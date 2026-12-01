---
name: shape-options
description: "Read active or selected 3D shape ribbon options and present visual 3D shape choices on the model to clarify ambiguous requests or propose design ideas."
---

# Shape options ribbon

Use `viewer_shape_options` to collaborate visually through the vertical 3D shape ribbon on the right side of the preview. Hovering any card previews its translucent 3D ghost directly on the model; clicking a card locks both the piece and its mounting spot.

## Read existing options first

`meshState.shapeRibbon` is a compact summary (`open`, `source`, `topic`, `selectedCard`, `selectedPlacement`, `cards`, and `recentNames`). It omits full `ops` trees to keep prompt context small.

Whenever `meshState.shapeRibbon` is open, has a `selectedCard`, or lists `matchedRecentNames` — or whenever the person refers to a numbered option (`#2`, `option 3`, `that one`) or a previously shown shape name — call `viewer_shape_options` with `action: "read"` (passing `cardIndex` or `recentName` when known) before editing CAD source. This returns the full canonical `ops` tree, `jointsRecipe`, exact `selectedPlacement` / `candidateMounts` (with `anchorPointsMm`, `mountSurface`, and `clearMoving`), and rigid mounting `surfaces`.

## When to show visual options

Use `viewer_shape_options` with `action: "show"` when a request has genuine visual or structural ambiguity (2–4 meaningfully different silhouettes, mechanisms, or attachment layouts) or when the person asks for design ideas or comparisons before rebuilding.

- Present 2–5 distinct, concrete options and ask one short plain-language question in chat (*"Hover #1–#3 on the right — which style should I build?"*). Wait for their reply before writing CAD edits.
- Do **not** call `show` when the person already selected an option, gave a clear single edit, or asked for a purely mechanical fix (clearance, tolerance, color, undo, or print check) with no visual design ambiguity.
- Options presented by you (`source: "agent"`) stay visible immediately and are protected from live typing overwrite while the person replies.

## Coordinate spaces for authored options

Prefer real-millimetre custom CAD op trees (`compose`, `sweep`, `loft`, `extrude`, `revolve`) over generic unit-space catalog shortcuts when proposing parts for a loaded model. Pass op fields either directly on each card (`{ label, note?, mount?, space, op, ... }`) or under `ops` (`{ label, note?, mount?, ops: { space, op, ... } }`):

- **`space: "model_mm"` (preferred when editing a model whose source you inspected):** Author coordinates directly in the model's own millimetre Z-up frame (identical to `build123d` coordinates in `source/*.py`). The ghost renders 1:1 at exact model coordinates with no mount-frame conversion, and `S.build(card["ops"])` reproduces the exact B-Rep solid in place.
- **`space: "mount_mm"` + `mount`:** Call `action: "read"` first to inspect rigid `surfaces` (`id`, `size: [W, H]`, and pre-projected `inFront` boxes). Author coordinates in the surface's right-handed millimetre frame: origin `(0, 0, 0)` at the surface center, `X` across width (`-W/2..+W/2`, use `mirror: "x"` for symmetric beams), `+Y` projecting outward from the surface (`y = 0` flush on the wall), and `Z` along height (`-H/2..+H/2`, Z up on walls). Include `mount: { surfaceId, targetRegionId?, relation, anchorPattern, clearanceMm, label, alternates? }`; the person can hover alternate walls on the mesh, and `S.build(card["ops"], mount=placement)` transforms the B-Rep onto the chosen wall 1:1.
- **Catalog `preset` + `params`:** Use for standard single mechanisms or scratch ideas without a loaded model (e.g. `spur_gear`, `compact_hinge`, `spoiler_wing`, `arch_handle`, `box_block`).

## Custom CAD op schema

Every op node supports optional `pos: [x,y,z]`, `rot: [rx,ry,rz]` (degrees), `mirror: "x"|"y"|"z"`, `repeat: { count, axis }`, and `role: "cutout"`. Set `space: "model_mm"` or `"mount_mm"` on the root op (coordinates within `±400 mm`; omit `space` for unit-space `[-1, 1]` scratch shapes):

- `sweep`: `path: [[x,y,z], ...]` (2–48 pts), `rStart` (`0.4–60` mm), `rEnd?`, `section?` (`"circle"|"oval"|"rect"|"oct"|"hex"`), `smooth?` (bool, default `true`), `hollow?` (bool).
- `extrude`: `points: [[x,y], ...]` (3–64 pts), `depth` (`0.5–400` mm), `bevel?` (`0–15` mm), `axis?` (`"z"|"y"|"x"`).
- `loft`: `sections: [{ z, shape: "circle"|"oval"|"rect"|"rounded_rect"|"chamfer_rect"|"airfoil"|"poly", rx, ry?, x?, y?, rotDeg?, sides? }, ...]` (2–10 sections), `hollow?`.
- `revolve`: `profile: [[r,z], ...]` (2–48 pts), `arcDeg?` (`20–360`).
- `compose`: `children: [...]` (1–32 nested ops, max depth 3).

## Authoring clean, printable options

- Keep every option structurally sound and grounded onto rigid geometry (never floating or bolted onto a `moving: true` sub-part). Maintain at least `3 mm` clearance around moving parts and their swing/travel envelopes.
- Use realistic printable dimensions (`rStart >= 1.5 mm` for beams, `smooth: false` for crisp straight structural members, `smooth: true` for curved roll bars or tubes, `section: "oct" | "rect" | "circle"`).
- Give each card a short plain-language `label` (2–3 words) and a brief `note` explaining the visual difference. Make the 2–5 cards genuinely distinct in silhouette or construction.

## Building and clearing

Build the chosen piece directly from `cad_status().shapes` (`S = types.SimpleNamespace(**runpy.run_path(shapes_path))`):

- `space == "model_mm"` → `part = S.build(card["ops"], label=...)` (exact 1:1 model-local millimetres, no rescaling).
- `space == "mount_mm"` → `part = S.build(card["ops"], mount=placement, label=...)` (exact 1:1 transform onto `mountSurface`, no rescaling).
- Unit-space catalog/custom → `part = S.build(card["ops"], size_mm=..., label=...)` (or use `card["jointsRecipe"]` from `rumi_joints.py` for movable mechanisms).

After publishing and loading the finished model revision, call `viewer_shape_options` with `action: "clear"` so stale options do not linger over the finished preview (the 50-piece recent cache remains searchable by name if the person changes their mind).

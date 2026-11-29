/** Zoom-driven facet and recursive sub-cell addressing, exact triangle clipping, and B-Rep USD parsing. */
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { createNamedRegionIndex, createNamedRegionVisual } from '../viewer/viewport/named-regions.js'
import {
  brepFaceForTriangle,
  clipTrianglesByPlanes,
  normalizeSubRegionSpec,
  triangleModelLocalNormal,
} from '../viewer/viewport/sub-regions.js'
import { parseUsdModel } from '../viewer/viewport/usd.js'

function boxMesh(width: number, height: number, depth: number, name = 'Hood') {
  const geometry = new THREE.BoxGeometry(width, height, depth).toNonIndexed()
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial())
  mesh.name = name
  const model = new THREE.Group()
  model.name = 'Model'
  model.add(mesh)
  const placement = new THREE.Group()
  placement.add(model)
  placement.updateMatrixWorld(true)
  return { mesh, model, placement }
}

function triangleAreaSum(positions: Float32Array) {
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), tri = new THREE.Triangle()
  let area = 0
  for (let i = 0; i < positions.length; i += 9) {
    a.fromArray(positions, i)
    b.fromArray(positions, i + 3)
    c.fromArray(positions, i + 6)
    tri.set(a, b, c)
    area += tri.getArea()
  }
  return area
}

describe('sub-regions and B-Rep topology', () => {
  it('clips a 2-triangle flat face recursively into exact quarters, sixteenths, and sixty-fourths', () => {
    const { mesh, model, placement } = boxMesh(40, 40, 10)
    // Top (+Z) face of BoxGeometry(40, 40, 10) has 2 triangles covering 40 × 40 = 1600 mm².
    const pos = mesh.geometry.getAttribute('position')
    const topFaces: number[] = []
    for (let f = 0; f < pos.count / 3; f++) {
      const z0 = pos.getZ(f * 3), z1 = pos.getZ(f * 3 + 1), z2 = pos.getZ(f * 3 + 2)
      if (z0 > 4.9 && z1 > 4.9 && z2 > 4.9) topFaces.push(f)
    }
    expect(topFaces).toHaveLength(2)

    const panel = {
      id: 'front-hood', name: 'Front hood',
      location: { kind: 'surface', parts: [{ partPath: ['Model', 'Hood'], faceRanges: [[topFaces[0], topFaces[0] + 1], [topFaces[1], topFaces[1] + 1]] }] },
    }
    const index = createNamedRegionIndex(model, placement, [panel])
    const surfaceHit = {
      object: mesh,
      faceIndex: topFaces[0],
      point: new THREE.Vector3(15, 15, 5),
      surfaceId: 1,
    }
    const cameraAxes = { right: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, 1, 0), toCamera: new THREE.Vector3(0, 0, 1) }

    // Far zoom -> stays whole Front hood without sub-region.
    const farRay = new THREE.Ray(new THREE.Vector3(15, 15, 400), new THREE.Vector3(0, 0, -1))
    const far = index.pick(surfaceHit, mesh, farRay, 0.0024, cameraAxes)
    expect(far?.named.region.id).toBe('front-hood')
    expect(far?.subRegion).toBeUndefined()

    // Zoom depth 1: 40 mm face at ~180 px -> splits into 20 × 20 mm = 400 mm² quarter.
    const depth1Ray = new THREE.Ray(new THREE.Vector3(15, 15, 90), new THREE.Vector3(0, 0, -1))
    const d1 = index.pick(surfaceHit, mesh, depth1Ray, 0.0024, cameraAxes)
    expect(d1?.subRegion).toBeTruthy()
    expect(d1!.subRegion.level).toBe('subcell')
    expect(d1!.subRegion.depth).toBe(1)
    expect(d1!.subRegion.label).toContain('Front hood')
    expect(d1!.subRegion.label).toContain('upper-right')
    expect(triangleAreaSum(d1!.subRegion.modelLocalPositions)).toBeCloseTo(400, 1)

    // Zoom depth 2: 2x closer -> 10 × 10 mm = 100 mm² sixteenth.
    const depth2Ray = new THREE.Ray(new THREE.Vector3(15, 15, 45), new THREE.Vector3(0, 0, -1))
    const d2 = index.pick(surfaceHit, mesh, depth2Ray, 0.0024, cameraAxes)
    expect(d2?.subRegion.depth).toBe(2)
    expect(triangleAreaSum(d2!.subRegion.modelLocalPositions)).toBeCloseTo(100, 1)

    // Zoom depth 3: 2x closer again -> 5 × 5 mm = 25 mm² sixty-fourth!
    const depth3Ray = new THREE.Ray(new THREE.Vector3(15, 15, 22), new THREE.Vector3(0, 0, -1))
    const d3 = index.pick(surfaceHit, mesh, depth3Ray, 0.0024, cameraAxes)
    expect(d3?.subRegion.depth).toBe(3)
    expect(triangleAreaSum(d3!.subRegion.modelLocalPositions)).toBeCloseTo(25, 1)

    // Canonical address round-trips identically through resolveSubRegion.
    const replayed = index.resolveSubRegion('front-hood', d2!.subRegion.address, cameraAxes)
    expect(replayed).toBeTruthy()
    expect(replayed!.boundsMm).toEqual(d2!.subRegion.boundsMm)

    // Directional shorthand clips cleanly on the flat horizontal face.
    const dir = index.resolveSubRegion('front-hood', 'upper-left', cameraAxes)
    expect(dir).toBeTruthy()
    expect(dir!.boundsMm[0]).toBeCloseTo(-20, 2)
    expect(dir!.boundsMm[3]).toBeCloseTo(0, 2)
    expect(triangleAreaSum(dir!.parts[0].nodeLocalPositions)).toBeCloseTo(400, 1)

    // Clipped visual renders and disposes cleanly.
    const scene = new THREE.Scene()
    const visual = createNamedRegionVisual(d2!.subRegion, scene, placement, 0x9ab9e1, (n: THREE.Mesh) => n, 0.5)
    visual.update()
    expect(visual.root.children).toHaveLength(1)
    visual.dispose()
    expect(scene.children).toHaveLength(0)
  })

  it('refines a multi-facet leaf region to individual facets before subdividing', () => {
    const { mesh, model, placement } = boxMesh(40, 40, 20)
    const whole = { id: 'front-hood', name: 'Front hood', location: { kind: 'surface', parts: [{ partPath: ['Model', 'Hood'] }] } }
    const index = createNamedRegionIndex(model, placement, [whole])
    const pos = mesh.geometry.getAttribute('position')
    const frontFace = Array.from({ length: pos.count / 3 }, (_, i) => i).find(f =>
      pos.getX(f * 3) > 19.9 && pos.getX(f * 3 + 1) > 19.9 && pos.getX(f * 3 + 2) > 19.9)!
    const hit = { object: mesh, faceIndex: frontFace, point: new THREE.Vector3(20, 12, 6), surfaceId: 1 }
    const cameraAxes = { right: new THREE.Vector3(0, 1, 0), up: new THREE.Vector3(0, 0, 1), toCamera: new THREE.Vector3(1, 0, 0) }

    // Medium zoom: facet level (`front face`), depth 0.
    // At distance 80 mm (x=100 -> 20), 20 mm tall front face spans ~104 px (between 88 px facet threshold and 110 px subcell gate).
    const facetRay = new THREE.Ray(new THREE.Vector3(100, 12, 6), new THREE.Vector3(-1, 0, 0))
    const facetPick = index.pick(hit, mesh, facetRay, 0.0024, cameraAxes)
    expect(facetPick?.subRegion).toBeTruthy()
    expect(facetPick!.subRegion.level).toBe('facet')
    expect(facetPick!.subRegion.depth).toBe(0)
    expect(facetPick!.subRegion.label).toBe('Front hood · front face')
    expect(facetPick!.subRegion.normal).toEqual([1, 0, 0])

    // Closer zoom: subcell inside front face (`upper-right`, since +Y is right when looking from +X toward -X).
    const subRay = new THREE.Ray(new THREE.Vector3(60, 12, 6), new THREE.Vector3(-1, 0, 0))
    const subPick = index.pick(hit, mesh, subRay, 0.0024, cameraAxes)
    expect(subPick?.subRegion.level).toBe('subcell')
    expect(subPick!.subRegion.depth).toBeGreaterThanOrEqual(1)
    expect(subPick!.subRegion.label).toContain('front face')
    expect(subPick!.subRegion.label).toContain('upper-right')
  })

  it('parses rumi:brepFaces on both single-color and GeomSubset-reordered two-color USD meshes', async () => {
    // 4-triangle mesh with 2 B-Rep faces: face 0 = tris [0, 2), face 1 = tris [2, 4).
    // GeomSubsets put tris [2, 3] first (matA) and tris [0, 1] second (matB), reversing viewer order!
    const brepJson = JSON.stringify([
      { id: 0, range: [0, 2], kind: 'plane', areaMm2: 100, centerMm: [5, 5, 10], normal: [0, 0, 1] },
      { id: 1, range: [2, 4], kind: 'cylinder', areaMm2: 50, centerMm: [10, 5, 5], normal: [1, 0, 0], radiusMm: 4 },
    ])
    const usd = `#usda 1.0
(
    defaultPrim = "Model"
    metersPerUnit = 1
    upAxis = "Z"
)

def Xform "Model" (
    prepend apiSchemas = ["IsaacRobotAPI"]
)
{
    rel isaac:physics:robotLinks = [</Model/Part>]
    rel isaac:physics:robotJoints = []
    token rumi:manufacturingMode = "print-in-place"

    def Scope "Materials"
    {
        def Material "matA"
        {
            token outputs:surface.connect = </Model/Materials/matA/PreviewSurface.outputs:surface>
            def Shader "PreviewSurface"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0.2, 0.4, 0.9)
                token outputs:surface
            }
        }
        def Material "matB"
        {
            token outputs:surface.connect = </Model/Materials/matB/PreviewSurface.outputs:surface>
            def Shader "PreviewSurface"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0.9, 0.9, 0.9)
                token outputs:surface
            }
        }
    }

    def Mesh "Part" (
        active = true
        prepend apiSchemas = ["IsaacLinkAPI", "PhysicsRigidBodyAPI", "PhysicsCollisionAPI", "MaterialBindingAPI"]
    )
    {
        float3[] extent = [(0, 0, 0), (0.01, 0.01, 0.01)]
        int[] faceVertexCounts = [3, 3, 3, 3]
        int[] faceVertexIndices = [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]
        point3f[] points = [(0, 0, 0.01), (0.01, 0, 0.01), (0.01, 0.01, 0.01), (0, 0.01, 0.01), (0.01, 0, 0), (0.01, 0.01, 0), (0.01, 0.01, 0.01), (0.01, 0, 0.01)]
        uniform token subdivisionScheme = "none"
        rel material:binding = </Model/Materials/matA>
        string rumi:brepFaces = ${JSON.stringify(brepJson)}

        def GeomSubset "matA" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            uniform token elementType = "face"
            uniform token familyName = "materialBind"
            int[] indices = [2, 3]
            rel material:binding = </Model/Materials/matA>
        }

        def GeomSubset "matB" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            uniform token elementType = "face"
            uniform token familyName = "materialBind"
            int[] indices = [0, 1]
            rel material:binding = </Model/Materials/matB>
        }
    }
}
`
    const parsed = await parseUsdModel(new TextEncoder().encode(usd).buffer)
    const mesh = parsed.root.getObjectByName('Part') as THREE.Mesh
    expect(mesh.userData.rumiBrepFaces).toBeTruthy()
    // Because matA (indices [2, 3]) was emitted first, viewer triangles 0 & 1 belong to B-Rep face 1 (cylinder),
    // and viewer triangles 2 & 3 belong to B-Rep face 0 (plane)!
    expect(brepFaceForTriangle(mesh, 0)).toMatchObject({ id: 1, kind: 'cylinder', radiusMm: 4 })
    expect(brepFaceForTriangle(mesh, 1)).toMatchObject({ id: 1, kind: 'cylinder', radiusMm: 4 })
    expect(brepFaceForTriangle(mesh, 2)).toMatchObject({ id: 0, kind: 'plane' })
    expect(brepFaceForTriangle(mesh, 3)).toMatchObject({ id: 0, kind: 'plane' })
    expect(triangleModelLocalNormal(mesh, null, 2)).toEqual([0, 0, 1])
    expect(triangleModelLocalNormal(mesh, null, 0)).toEqual([1, 0, 0])
  })

  it('validates subRegion selectors strictly and clips arbitrary half-planes cleanly', () => {
    expect(normalizeSubRegionSpec('upper-left')).toBe('upper-left')
    expect(normalizeSubRegionSpec('Front Upper Left')).toBe('front-upper-left')
    expect(normalizeSubRegionSpec('b14/01/11')).toBe('b14/01/11')
    expect(normalizeSubRegionSpec('front-hood/s12/u0')).toBe('front-hood/s12/u0')
    expect(() => normalizeSubRegionSpec('')).toThrow()
    expect(() => normalizeSubRegionSpec('b14/invalid')).toThrow()
    expect(() => normalizeSubRegionSpec('diagonal-weird')).toThrow()
    expect(() => normalizeSubRegionSpec('b1/' + Array(10).fill('01').join('/'))).toThrow()

    const { mesh } = boxMesh(10, 10, 10)
    expect(clipTrianglesByPlanes(mesh, [0], new THREE.Matrix4(), [{ normal: new THREE.Vector3(1, 0, 0), offset: 100, keepGreater: true }])).toBeNull()
  })
})

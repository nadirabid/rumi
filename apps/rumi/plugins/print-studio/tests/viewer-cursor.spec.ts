/** Cursor requests are session-local and complete only from a matching fresh response. */
import { afterEach, expect, it, vi } from 'vitest'
import { createCursorRequests, validateCursorSnapshot } from '../viewer/cursor.js'
import { encodeStl } from '../viewer/stl.js'

afterEach(() => vi.useRealTimers())

const identity = { sceneRevision: 2, design: null }
function snapshot() {
  return { status: 'captured', capturedAt: '2026-11-03T20:00:00.000Z', identity,
    region: { objectId: 'part', partPath: ['box'], faceIndex: 0, worldPoint: [1, 2, 3], worldRadius: 4, modelLocalPoint: null, modelLocalBlob: null },
    camera: { position: [0, 0, 10], target: [0, 0, 0], up: [0, 0, 1], fov: 40, aspect: 1 },
    image: 'data:image/png;base64,cG5n',
  }
}

it('matches both request and scene identities without reusing a completed capture', async () => {
  const broker = createCursorRequests()
  try {
    const first = broker.request('a', identity, new AbortController().signal)
    const request = broker.read('a')!
    expect(await broker.request('a', identity, new AbortController().signal)).toEqual({ status: 'busy' })
    expect(broker.deliver('b', request.id, snapshot(), identity)).toBe(false)
    expect(broker.deliver('a', 'old-id', snapshot(), identity)).toBe(false)
    expect(broker.deliver('a', request.id, snapshot(), identity)).toBe(true)
    expect(await first).toEqual(snapshot())
    expect(broker.read('a')).toBeNull()
    const next = broker.request('a', identity, new AbortController().signal)
    expect(broker.read('a')!.id).not.toBe(request.id)
    broker.deliver('a', broker.read('a')!.id, snapshot(), { ...identity, sceneRevision: 3 })
    expect(await next).toEqual({ status: 'stale_view' })
    const staleRenderer = broker.request('a', identity, new AbortController().signal)
    broker.deliver('a', broker.read('a')!.id, { ...snapshot(), identity: { ...identity, sceneRevision: 1 } }, identity)
    expect(await staleRenderer).toEqual({ status: 'stale_view' })
  } finally { broker.dispose() }
})

it('resolves pending work on timeout, cancellation, eviction and disposal', async () => {
  vi.useFakeTimers()
  const broker = createCursorRequests()
  try {
    const timeout = broker.request('a', identity, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(8000)
    expect(await timeout).toEqual({ status: 'viewer_unavailable', reason: 'response_timeout' })
    const controller = new AbortController()
    const aborted = broker.request('a', identity, controller.signal)
    controller.abort()
    expect(await aborted).toEqual({ status: 'cancelled' })
    expect(() => broker.request('a', identity, controller.signal)).toThrow()
    const evicted = broker.request('a', identity, new AbortController().signal)
    broker.cancel('a')
    expect(await evicted).toEqual({ status: 'viewer_unavailable', reason: 'scene_evicted' })
    const closing = broker.request('b', identity, new AbortController().signal)
    broker.dispose()
    expect(await closing).toEqual({ status: 'viewer_unavailable', reason: 'viewer_closed' })
    expect(vi.getTimerCount()).toBe(0)
    expect(await broker.request('c', identity, new AbortController().signal)).toEqual({ status: 'viewer_unavailable', reason: 'viewer_closed' })
  } finally { broker.dispose() }
})

it('rejects malformed region/image data and strips fields from non-captures', () => {
  expect(validateCursorSnapshot({ status: 'no_hit', image: 'stale' })).toEqual({ status: 'no_hit' })
  expect(validateCursorSnapshot({ status: 'viewer_unavailable', reason: 'viewer_hidden', image: 'stale' }))
    .toEqual({ status: 'viewer_unavailable', reason: 'viewer_hidden' })
  expect(validateCursorSnapshot({ status: 'viewer_unavailable', reason: 'response_timeout' })).toEqual({ status: 'viewer_unavailable' })
  expect(() => validateCursorSnapshot({ ...snapshot(), image: 'data:text/html;base64,cG5n' })).toThrow('image')
  expect(() => validateCursorSnapshot({ ...snapshot(), region: { ...snapshot().region, worldRadius: NaN } })).toThrow('region')
  expect(() => validateCursorSnapshot({ ...snapshot(), region: { ...snapshot().region, modelLocalBlob: { center: [0, 0, 0], radii: [-1, 1, 1], rotationDegrees: [0, 0, 0] } } })).toThrow('model-local')
  expect(() => validateCursorSnapshot({ ...snapshot(), camera: { ...snapshot().camera, fov: 180 } })).toThrow('camera')
})

it('accepts bounded binary STL only for an editable model selection', () => {
  const meshBytes = Buffer.from(encodeStl([0, 0, 0, 1, 0, 0, 0, 1, 0]))
  const meshStl = meshBytes.toString('base64')
  const editable = {
    ...snapshot(),
    identity: { ...identity, design: { path: 'model.usda', revision: 1, url: '/model.usda' } },
    region: { ...snapshot().region, modelLocalPoint: [0, 0, 0], selection: { partPath: ['box'], surfaceId: 1, mode: 'surface' } },
    meshStl,
  }
  expect(validateCursorSnapshot(editable)).toMatchObject({ meshBytes })
  expect(() => validateCursorSnapshot({ ...snapshot(), meshStl })).toThrow('cursor mesh')
  expect(() => validateCursorSnapshot({ ...editable, meshStl: meshBytes.subarray(0, -1).toString('base64') })).toThrow('cursor mesh')
  expect(() => validateCursorSnapshot({ ...editable, meshUnavailable: 'empty_selection' })).toThrow('cursor mesh')
})

it('validates surface, curve, and point named region snapshots and rejects malformed namedRegion payloads', () => {
  const meshBytes = Buffer.from(encodeStl([0, 0, 0, 1, 0, 0, 0, 1, 0]))
  const meshStl = meshBytes.toString('base64')
  const designIdentity = { ...identity, design: { path: 'model.usda', revision: 1, url: '/model.usda' } }
  const blob = { center: [1, 2, 3], radii: [2, 2, 2], rotationDegrees: [0, 0, 0] }
  const surfaceNamed = {
    ...snapshot(),
    identity: designIdentity,
    region: {
      objectId: null, partPath: ['Model', 'shell'], faceIndex: 4, worldPoint: [1, 2, 3], worldRadius: 4,
      modelLocalPoint: [1, 2, 3], modelLocalBlob: blob,
      selection: { partPath: ['Model', 'shell'], surfaceId: 2, mode: 'named' },
      namedRegion: { id: 'panel', name: 'Panel', kind: 'surface', path: [{ id: 'shell', name: 'Shell' }, { id: 'panel', name: 'Panel' }] },
    },
    meshStl,
  }
  expect(validateCursorSnapshot(surfaceNamed)).toMatchObject({
    meshBytes,
    region: {
      selection: { partPath: ['Model', 'shell'], surfaceId: 2, mode: 'named' },
      namedRegion: surfaceNamed.region.namedRegion,
    },
  })

  const pointNamed = {
    ...snapshot(),
    identity: designIdentity,
    region: {
      objectId: null, partPath: [], faceIndex: null, worldPoint: [2, 3, 4], worldRadius: 1.5,
      modelLocalPoint: [1, 2, 3], modelLocalBlob: null,
      namedRegion: { id: 'pivot', name: 'Pivot', kind: 'point', path: [{ id: 'pivot', name: 'Pivot' }] },
    },
    meshUnavailable: 'empty_selection',
  }
  expect(validateCursorSnapshot(pointNamed)).toMatchObject({
    meshUnavailable: 'empty_selection',
    region: { faceIndex: null, partPath: [], modelLocalPoint: [1, 2, 3], modelLocalBlob: null, namedRegion: pointNamed.region.namedRegion },
  })

  const curveNamed = {
    ...pointNamed,
    region: {
      ...pointNamed.region,
      namedRegion: { id: 'opening', name: 'Opening', kind: 'curve', path: [{ id: 'opening', name: 'Opening' }] },
    },
  }
  expect(validateCursorSnapshot(curveNamed)).toMatchObject({
    meshUnavailable: 'empty_selection',
    region: { namedRegion: curveNamed.region.namedRegion },
  })

  expect(validateCursorSnapshot({ status: 'viewer_unavailable', reason: 'named_regions' })).toEqual({ status: 'viewer_unavailable' })
  expect(() => validateCursorSnapshot({ ...surfaceNamed, identity })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: { ...surfaceNamed.region.namedRegion, id: 'BAD' } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: { ...surfaceNamed.region.namedRegion, id: 'remainder', path: [{ id: 'remainder', name: 'Panel' }] } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: { ...surfaceNamed.region.namedRegion, name: ' Panel ' } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: { ...surfaceNamed.region.namedRegion, kind: 'volume' } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: { ...surfaceNamed.region.namedRegion, path: [] } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: { ...surfaceNamed.region.namedRegion, path: [{ id: 'panel', name: 'Panel' }, { id: 'panel', name: 'Panel' }] } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: { ...surfaceNamed.region.namedRegion, path: [{ id: 'shell', name: 'Shell' }] } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, selection: { partPath: ['Model', 'shell'], surfaceId: 2, mode: 'surface' } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...surfaceNamed, region: { ...surfaceNamed.region, namedRegion: undefined } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...pointNamed, region: { ...pointNamed.region, namedRegion: { id: 'pivot', name: 'Pivot', kind: 'point', path: [{ id: 'shell', name: 'Shell' }, { id: 'pivot', name: 'Pivot' }] } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...pointNamed, region: { ...pointNamed.region, faceIndex: 0 } })).toThrow('region')
  expect(() => validateCursorSnapshot({ ...pointNamed, region: { ...pointNamed.region, partPath: ['Model'] } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...pointNamed, region: { ...pointNamed.region, selection: { partPath: ['Model'], surfaceId: 1, mode: 'named' } } })).toThrow('named region')
  expect(() => validateCursorSnapshot({ ...pointNamed, meshUnavailable: undefined, meshStl })).toThrow('cursor mesh')
  expect(() => validateCursorSnapshot({ ...snapshot(), region: { ...snapshot().region, faceIndex: null } })).toThrow('region')
})

it('validates surfaceNormal, brepFace, subRegion, and multi-pin payloads strictly', () => {
  const meshStl = Buffer.from(encodeStl(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))).toString('base64')
  const brepFace = { id: 4, kind: 'plane', areaMm2: 120, centerMm: [1, 2, 3], normal: [0, 0, 1] }
  const subRegion = {
    address: 'panel/b4/01',
    label: 'Panel · top face · upper-left',
    level: 'subcell',
    depth: 1,
    boundsMm: [0, 0, 3, 5, 5, 3],
    centerMm: [2.5, 2.5, 3],
    sizeMm: [5, 5],
    normal: [0, 0, 1],
    uAxis: [1, 0, 0],
    vAxis: [0, 1, 0],
    brepFace,
  }
  const rich = {
    ...snapshot(),
    identity: { sceneRevision: 2, design: { path: '/model.usda', revision: 1, url: '/model.usda', transform: {} } },
    meshStl,
    pins: [
      { index: 1, partPath: ['Model', 'shell'], faceIndex: 0, modelLocalPoint: [1, 2, 3], surfaceNormal: [0, 0, 1], brepFace, namedRegion: { id: 'panel', name: 'Panel', kind: 'surface', path: [{ id: 'panel', name: 'Panel' }] }, subRegion },
      { index: 2, partPath: ['Model', 'shell'], faceIndex: 1, modelLocalPoint: [6, 2, 3], surfaceNormal: [0, 0, 1], brepFace, namedRegion: { id: 'panel', name: 'Panel', kind: 'surface', path: [{ id: 'panel', name: 'Panel' }] } },
    ],
    region: {
      ...snapshot().region,
      objectId: null,
      partPath: ['Model', 'shell'],
      modelLocalPoint: [1, 2, 3],
      modelLocalBlob: { center: [1, 2, 3], radii: [2, 2, 2], rotationDegrees: [0, 0, 0] },
      surfaceNormal: [0, 0, 1],
      brepFace,
      selection: { partPath: ['Model', 'shell'], surfaceId: 2, mode: 'named' },
      namedRegion: { id: 'panel', name: 'Panel', kind: 'surface', path: [{ id: 'panel', name: 'Panel' }] },
      subRegion,
    },
  }
  const validated = validateCursorSnapshot(rich)
  expect(validated.region.surfaceNormal).toEqual([0, 0, 1])
  expect(validated.region.brepFace).toEqual(brepFace)
  expect(validated.region.subRegion).toEqual(subRegion)
  expect(validated.pins).toHaveLength(2)

  expect(() => validateCursorSnapshot({ ...rich, region: { ...rich.region, surfaceNormal: [NaN, 0, 1] } })).toThrow('region')
  expect(() => validateCursorSnapshot({ ...rich, region: { ...rich.region, brepFace: { ...brepFace, kind: 'mesh' } } })).toThrow('B-Rep')
  expect(() => validateCursorSnapshot({ ...rich, region: { ...rich.region, brepFace: { ...brepFace, radiusMm: -1 } } })).toThrow('B-Rep')
  expect(() => validateCursorSnapshot({ ...rich, region: { ...rich.region, subRegion: { ...subRegion, address: 'bad address' } } })).toThrow('sub-region')
  expect(() => validateCursorSnapshot({ ...rich, region: { ...rich.region, subRegion: { ...subRegion, level: 'facet', depth: 1 } } })).toThrow('sub-region')
  expect(() => validateCursorSnapshot({ ...rich, region: { ...rich.region, subRegion: { ...subRegion, boundsMm: [10, 0, 0, 5, 5, 5] } } })).toThrow('sub-region')
  expect(() => validateCursorSnapshot({ ...rich, pins: [rich.pins[0]] })).toThrow('pin')
  expect(() => validateCursorSnapshot({ ...rich, pins: [{ ...rich.pins[0], index: 2 }, rich.pins[1]] })).toThrow('pin')
})

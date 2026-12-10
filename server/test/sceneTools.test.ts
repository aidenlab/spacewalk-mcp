/**
 * The scene and state tools, through an MCP client: what each proposes to the Room, and what its
 * reply tells the model.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { describe, expect, it } from 'vitest'
import { readSessionString, writeSessionString, type Fetch } from '../src/session.ts'
import { registerTools } from '../src/tools.ts'
import type { ToolResult } from './mcp.ts'
import { joinAndSync } from './viewer.ts'

/** The network the tools see; a tool that reaches for it without a test saying so fails. */
const noNetwork: Fetch = async (url) => {
  throw new Error(`Unexpected fetch of ${url}`)
}

async function connect(fetch: Fetch = noNetwork) {
  const server = new McpServer({ name: 'spacewalk', version: '0.0.0' })
  registerTools(server, {
    viewerUrl: 'http://localhost:5173/',
    roomById: (id) => env.ROOM.getByName(id),
    hostRoomId: null,
    realizeTimeoutMs: 1000,
    cameraTimeoutMs: 500,
    fetch,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return client
}

async function call(name: string, args: Record<string, unknown>, fetch?: Fetch): Promise<ToolResult> {
  return (await (await connect(fetch)).callTool({ name, arguments: args })) as ToolResult
}

async function openRoom(): Promise<string> {
  const opened = await call('open_viewer', {})
  return (opened.structuredContent as { room: string }).room
}

async function stateOf(room: string) {
  return ((await env.ROOM.getByName(room).read()) as { state: Record<string, any> }).state
}

function text(result: ToolResult): string {
  expect(result.isError).toBeFalsy()
  return result.content[0].text!
}

const CAMERA = { position: { x: 1, y: 2, z: 3 }, target: { x: 0, y: 0, z: 0 } }

describe('news a Room stored before the camera left the proposals', () => {
  const STORED_CAMERA_NEWS = [
    { type: 'hand', version: 1, proposal: { type: 'set-camera', camera: CAMERA } },
    { type: 'hand', version: 2, proposal: { type: 'reset-camera' } },
  ]
  const storeNews = (room: string, news: object[]) =>
    runInDurableObject(env.ROOM.getByName(room), (_, ctx) => ctx.storage.put('news', news))

  it('is skipped in a reply, and the rest of the news still told', async () => {
    const room = await openRoom()
    const ball = { type: 'hand', version: 3, proposal: { type: 'step-ball-radius', direction: 'up' } }
    await storeNews(room, [...STORED_CAMERA_NEWS, ball])

    const reply = text(await call('read_viewer_state', { room }))

    expect(reply).toContain('Changed since your last reply, not by you: made the balls bigger.')
  })

  it('counts as nothing changed when it is all there is', async () => {
    const room = await openRoom()
    await storeNews(room, STORED_CAMERA_NEWS)

    const reply = text(await call('read_viewer_state', { room }))

    expect(reply).toContain('Nothing changed since your last reply that you did not cause.')
  })
})

describe('reset_camera', () => {
  it('says there is no camera to reset with no Viewer open, and makes no version', async () => {
    const room = await openRoom()

    const reply = text(await call('reset_camera', { room }))

    expect(reply).toMatch(/^No Viewer is open, so there is no camera to reset\./)
    expect(await env.ROOM.getByName(room).read()).toMatchObject({ version: 0 })
  })

  it('tells every Viewer, and waits for the holder alone to confirm', async () => {
    const room = await openRoom()
    const holder = await joinAndSync(room)
    const follower = await joinAndSync(room)

    const replying = call('reset_camera', { room })
    const asked = (await holder.next()) as { type: string; requestId: string }
    expect(asked).toMatchObject({ type: 'reset-camera', requestId: expect.any(String) })
    expect(await follower.next()).toEqual({ type: 'reset-camera' })
    holder.send({ type: 'camera-reset-done', requestId: asked.requestId })

    expect(text(await replying)).toMatch(/^The camera was reset/)
    expect(await env.ROOM.getByName(room).read()).toMatchObject({ version: 0 })
  })

  it('says so when the holder does not confirm in time', async () => {
    const room = await openRoom()
    await joinAndSync(room)
    expect(text(await call('reset_camera', { room }))).toMatch(/none confirmed it in time/)
  })
})

describe('set_background_color', () => {
  // Viewer settings hold three.js linear components, not sRGB; these are worked by hand from the
  // sRGB transfer function, and agree with THREE.Color.
  it.each([
    ['a hex color', '#808080', { r: 0.2158605, g: 0.2158605, b: 0.2158605 }],
    ['a hex color in capitals', '#FF8000', { r: 1, g: 0.2158605, b: 0 }],
    ['a hex color without its #', '808080', { r: 0.2158605, g: 0.2158605, b: 0.2158605 }],
    ['a short hex color', '#fff', { r: 1, g: 1, b: 1 }],
    ['a crayon', 'iron', { r: 0.0886556, g: 0.0886556, b: 0.0865005 }],
    ['a crayon in capitals', 'Snow', { r: 1, g: 1, b: 1 }],
    ['a crayon holding a color', 'licorice', { r: 0, g: 0, b: 0 }],
  ])('writes %s as its linear components', async (_, color, { r, g, b }) => {
    const room = await openRoom()

    const reply = text(await call('set_background_color', { room, color }))

    expect(reply).toMatch(/^Applied, not shown yet — no viewer is open\. Version 1\./)
    const { background } = (await stateOf(room)).viewerSettings
    expect(background.r).toBeCloseTo(r, 5)
    expect(background.g).toBeCloseTo(g, 5)
    expect(background.b).toBeCloseTo(b, 5)
  })

  it('leaves the rest of the viewer settings alone', async () => {
    const room = await openRoom()
    const before = (await stateOf(room)).viewerSettings

    await call('set_background_color', { room, color: 'lemon' })

    const { background, ...rest } = (await stateOf(room)).viewerSettings
    const { background: _, ...restBefore } = before
    expect(rest).toEqual(restBefore)
  })

  it.each(['chartreuse', '#12345', '#ggg', ''])('refuses %j, which is neither a crayon nor hex', async (color) => {
    const room = await openRoom()

    const result = await call('set_background_color', { room, color })

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('Apple crayon name or a hex color')
    expect((await stateOf(room)).viewerSettings.background).toEqual({ r: 1, g: 1, b: 1 })
  })

  it('lists every crayon in its description', async () => {
    const { tools } = await (await connect()).listTools()
    const { description } = tools.find(({ name }) => name === 'set_background_color')!
    for (const crayon of ['licorice', 'snow', 'iron', 'maraschino', 'seam_foam', 'carnation']) {
      expect(description).toContain(crayon)
    }
  })
})

describe('adjust_background', () => {
  it.each([
    // Ten points of HSL lightness in sRGB: white goes to 0.9, black to 0.1, each then made linear.
    ['darker', { r: 1, g: 1, b: 1 }, 0.787412],
    ['lighter', { r: 0, g: 0, b: 0 }, 0.0100228],
  ])('makes the background one step %s, moving its linear components', async (direction, background, linear) => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'set-viewer-settings', patch: { background } })

    const reply = text(await call('adjust_background', { room, direction }))

    expect(reply).toMatch(/Version 2\./)
    expect((await stateOf(room)).viewerSettings.background.r).toBeCloseTo(linear, 5)
  })
})

describe('colors read back to the model', () => {
  it('are hex as a person sees them, not linear components', async () => {
    const room = await openRoom()

    const reply = text(await call('set_background_color', { room, color: '#808080' }))

    expect(reply).toContain('"background": "#808080"')
    expect(reply).toContain('"gnomon": {\n      "visible": false,\n      "color": "#545453"')
    expect(reply).not.toMatch(/"r":/)
  })
})

describe('track coloring', () => {
  const GENES = { url: 'https://example.org/genes.bed', name: 'Genes' }

  async function withEnsemble() {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'load-ensemble', url: 'https://example.org/ensemble.sw' })
    return room
  }

  it('is set by set_track_coloring, which read_viewer_state then names', async () => {
    const room = await withEnsemble()

    const reply = text(await call('set_track_coloring', { room, ...GENES }))

    expect(reply).toMatch(/Version 2\./)
    expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(GENES)
    expect(text(await call('read_viewer_state', { room }))).toContain(
      'Track coloring: the beads are colored by the track Genes (https://example.org/genes.bed).',
    )
  })

  it('is cleared by clear_track_coloring, and read_viewer_state says none is set', async () => {
    const room = await withEnsemble()
    await call('set_track_coloring', { room, ...GENES })

    text(await call('clear_track_coloring', { room }))

    expect((await stateOf(room)).structureAppearance.trackColoring).toBeNull()
    expect(text(await call('read_viewer_state', { room }))).toContain(
      'Track coloring: none is set; the beads take the color ramp.',
    )
  })

  it('stays when a Viewer fails to draw it, and the reply carries the reason', async () => {
    const room = await withEnsemble()
    const viewer = await joinAndSync(room)

    const replying = call('set_track_coloring', { room, ...GENES })
    const { version } = (await viewer.next()) as { version: number }
    viewer.send({ type: 'realized', version, kind: 'trace', result: { outcome: 'failed', reason: 'not a BED file' } })
    const reply = text(await replying)

    expect(reply).toMatch(/^Applied, but the Viewer failed to draw it: not a BED file\./)
    expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(GENES)
  })

  it('is refused with no ensemble loaded', async () => {
    const room = await openRoom()
    const result = await call('set_track_coloring', { room, ...GENES })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Error: No ensemble is loaded\./)
  })
})

describe('read_viewer_state', () => {
  it('tells the viewer state, the Viewers connected and what the model did not cause', async () => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'set-render-style', style: 'ribbon' })

    const reply = text(await call('read_viewer_state', { room }))

    expect(reply).toContain('Viewers connected: 0.')
    expect(reply).toContain('Viewer state (version 1):')
    expect(reply).toContain('"renderStyle": "ribbon"')
  })

  it('changes nothing', async () => {
    const room = await openRoom()
    await call('read_viewer_state', { room })
    expect(await env.ROOM.getByName(room).read()).toMatchObject({ version: 0 })
  })

  it('is an error for a Room never opened', async () => {
    const result = await call('read_viewer_state', { room: 'JT89R774EC' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Error: No such Room as JT89R774EC\. Call open_viewer/)
  })

  it('is an error for an expired Room', async () => {
    const room = await openRoom()
    await runDurableObjectAlarm(env.ROOM.getByName(room))

    const result = await call('read_viewer_state', { room })

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('has expired')
  })
})

describe('read_viewer_count', () => {
  it('tells how many Viewers have joined, none yet', async () => {
    const room = await openRoom()

    const result = await call('read_viewer_count', { room })

    expect(result.structuredContent).toEqual({ viewers: 0 })
    expect(text(result)).toContain('Viewers connected: 0.')
  })

  it('counts the Viewers that have joined', async () => {
    const room = await openRoom()
    await joinAndSync(room)
    await joinAndSync(room)

    const result = await call('read_viewer_count', { room })

    expect(result.structuredContent).toEqual({ viewers: 2 })
    expect(text(result)).toContain('Viewers connected: 2.')
  })

  it('leaves a hand change for the next read_viewer_state to tell', async () => {
    const room = await openRoom()
    const viewer = await joinAndSync(room)
    viewer.send({ type: 'propose', proposal: { type: 'set-render-style', style: 'ribbon' } })
    expect(await viewer.next()).toMatchObject({ version: 1 })

    await call('read_viewer_count', { room })

    expect(text(await call('read_viewer_state', { room }))).toContain(
      'Changed since your last reply, not by you: switched to ribbon.',
    )
  })

  it('puts off the Room expiring for a day from the call', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const room = await openRoom()
    const stub = env.ROOM.getByName(room)
    await runInDurableObject(stub, (_, ctx) => ctx.storage.setAlarm(Date.now() + 1000))

    const before = Date.now()
    await call('read_viewer_count', { room })
    const after = Date.now()

    const alarm = await runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())
    expect(alarm).toBeGreaterThanOrEqual(before + DAY)
    expect(alarm).toBeLessThanOrEqual(after + DAY)
  })

  it('is an error for a Room never opened, as read_viewer_state words it', async () => {
    const result = await call('read_viewer_count', { room: 'JT89R774EC' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Error: No such Room as JT89R774EC\. Call open_viewer/)
    expect(result.structuredContent).toBeUndefined()
  })

  it('is an error for an expired Room, as read_viewer_state words it', async () => {
    const room = await openRoom()
    await runDurableObjectAlarm(env.ROOM.getByName(room))

    const result = await call('read_viewer_count', { room })

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(new RegExp(`^Error: Room ${room} has expired`))
  })
})

const ENSEMBLE_URL = 'https://example.org/ensemble.sw'

/** A shortener that is down: the long URL is what the model gets. */
const shortenerDown: Fetch = async () => new Response('down', { status: 503 })

/** The URL a reply offers, and its session parameters as session strings. */
function shareableUrlIn(reply: string) {
  const url = new URL(reply.match(/https?:\S+/)![0])
  return { url, session: url.searchParams.get('spacewalkSessionURL')!, settings: url.searchParams.get('viewerSettings')! }
}

describe('get_shareable_url', () => {
  it('writes the session block and the viewer settings beside it, on the viewer page, with no Room', async () => {
    const room = await openRoom()
    const stub = env.ROOM.getByName(room)
    await stub.propose({ type: 'load-ensemble', url: ENSEMBLE_URL })
    await stub.propose({ type: 'select-ensemble-group', key: 'groupB' })
    await stub.propose({ type: 'select-trace', key: '12' })
    await stub.propose({ type: 'set-render-style', style: 'ribbon' })
    await stub.propose({ type: 'step-ball-radius', direction: 'up' })
    await stub.propose({ type: 'set-viewer-settings', patch: { background: { r: 0, g: 0, b: 0 } } })
    const viewer = await joinAndSync(room)

    const replying = call('get_shareable_url', { room }, shortenerDown)
    const { requestId } = (await viewer.next()) as { requestId: string }
    const place = { url: ENSEMBLE_URL, groupKey: 'groupB', traceKey: '12' }
    viewer.send({ type: 'camera-answer', requestId, pose: { place, camera: CAMERA } })
    const reply = text(await replying)
    expect(reply).not.toContain('framed')
    const { url, session, settings } = shareableUrlIn(reply)

    expect(url.origin + url.pathname).toBe('http://localhost:5173/')
    expect(url.searchParams.has('room')).toBe(false)
    expect(url.search).toMatch(/^\?spacewalkSessionURL=blob:[A-Za-z0-9._-]+&viewerSettings=blob:[A-Za-z0-9._-]+$/)
    expect(await readSessionString(session)).toEqual({
      url: ENSEMBLE_URL,
      traceKey: '12',
      ensembleGroupKey: 'groupB',
      renderStyle: 'render-style-ribbon',
      structureAppearance: {
        ballRadiusIndex: 6,
        stickRadiusIndex: 5,
        sticksVisible: true,
        pointSizeRadiusFraction: null,
        pointOpacity: 0.375,
        colorRamp: 'peter_kovesi_rainbow_bgyr_35_85_c72_n256',
        isCircular: false,
        trackColoring: null,
      },
      // Spacewalk spells the camera's target tx, ty, tz, as CameraLightingRig.getState does.
      cameraLightingRig: { position: { x: 1, y: 2, z: 3 }, target: { tx: 0, ty: 0, tz: 0 } },
    })
    expect(await readSessionString(settings)).toEqual((await stateOf(room)).viewerSettings)
  })

  it('opens framed, and says so, when the holder answers for a place the Room has left', async () => {
    const room = await openRoom()
    const stub = env.ROOM.getByName(room)
    await stub.propose({ type: 'load-ensemble', url: ENSEMBLE_URL })
    await stub.propose({ type: 'select-trace', key: '7' })
    const viewer = await joinAndSync(room)

    const replying = call('get_shareable_url', { room }, shortenerDown)
    const { requestId } = (await viewer.next()) as { requestId: string }
    const place = { url: ENSEMBLE_URL, groupKey: null, traceKey: '6' }
    viewer.send({ type: 'camera-answer', requestId, pose: { place, camera: CAMERA } })
    const reply = text(await replying)

    expect(reply).toContain('still catching up')
    const block = (await readSessionString(shareableUrlIn(reply).session)) as Record<string, unknown>
    expect(block).not.toHaveProperty('cameraLightingRig')
  })

  it('opens framed, and says so, when the holder does not answer in time', async () => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'load-ensemble', url: ENSEMBLE_URL })
    await joinAndSync(room)

    const reply = text(await call('get_shareable_url', { room }, shortenerDown))

    expect(reply).toContain('did not report its camera in time')
    const block = (await readSessionString(shareableUrlIn(reply).session)) as Record<string, unknown>
    expect(block).not.toHaveProperty('cameraLightingRig')
  })

  it('opens framed, and says so, when no Viewer is open', async () => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'load-ensemble', url: ENSEMBLE_URL })

    const reply = text(await call('get_shareable_url', { room }, shortenerDown))

    expect(reply).toContain('No Viewer is open, so there is no camera')
    const block = (await readSessionString(shareableUrlIn(reply).session)) as Record<string, unknown>
    expect(block).not.toHaveProperty('cameraLightingRig')
  })

  it('uses a loaded session\'s pose while no Viewer has drawn it', async () => {
    const room = await openRoom()
    const session = await writeSessionString({
      url: ENSEMBLE_URL,
      cameraLightingRig: { position: CAMERA.position, target: { tx: 0, ty: 0, tz: 0 } },
    })
    await call('load_session', { room, session })

    const reply = text(await call('get_shareable_url', { room }, shortenerDown))

    expect(reply).not.toContain('framed')
    expect(await readSessionString(shareableUrlIn(reply).session)).toMatchObject({
      cameraLightingRig: { position: CAMERA.position, target: { tx: 0, ty: 0, tz: 0 } },
    })
  })

  it('writes the first trace for a Room at the default, and no group or camera', async () => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'load-ensemble', url: ENSEMBLE_URL })

    const { session } = shareableUrlIn(text(await call('get_shareable_url', { room }, shortenerDown)))

    // Spacewalk reads the trace with parseInt: a missing one would be NaN, not the default.
    const block = (await readSessionString(session)) as Record<string, unknown>
    expect(block).toMatchObject({ traceKey: '0', renderStyle: 'render-style-ball-stick' })
    expect(block).not.toHaveProperty('ensembleGroupKey')
    expect(block).not.toHaveProperty('cameraLightingRig')
  })

  it('writes the group a Viewer named after drawing the load, and never the group keys', async () => {
    const room = await openRoom()
    const stub = env.ROOM.getByName(room)
    await stub.propose({ type: 'load-ensemble', url: ENSEMBLE_URL })
    await stub.learn(1, { kind: 'trace', groupKey: 'replica0_chr1', groupKeys: ['replica0_chr1', 'replica0_chr2'] })

    const { session } = shareableUrlIn(text(await call('get_shareable_url', { room }, shortenerDown)))

    const block = (await readSessionString(session)) as Record<string, unknown>
    expect(block).toMatchObject({ ensembleGroupKey: 'replica0_chr1' })
    expect(JSON.stringify(block)).not.toContain('replica0_chr2')
  })

  it('is shortened as the full app does, asking from the viewer page\'s origin', async () => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'load-ensemble', url: ENSEMBLE_URL })
    const asked: { url: string; init?: RequestInit }[] = []

    const reply = text(
      await call('get_shareable_url', { room }, async (url, init) => {
        asked.push({ url, init })
        return Response.json({ data: { tiny_url: 'https://t.3dg.io/xyz' } })
      }),
    )

    expect(reply).toContain('https://t.3dg.io/xyz')
    expect(asked).toHaveLength(1)
    expect(asked[0].url).toBe('https://spacewalk.aidenlab.org/shorten')
    expect(asked[0].init?.method).toBe('POST')
    // sw-shortlink only answers its own origins, and only for links to the origin asking.
    expect(new Headers(asked[0].init?.headers).get('Origin')).toBe('http://localhost:5173')
    const { url } = JSON.parse(asked[0].init?.body as string)
    expect(url).toMatch(/^http:\/\/localhost:5173\/\?spacewalkSessionURL=blob:/)
  })

  it.each<[string, Fetch]>([
    ['refuses', shortenerDown],
    ['answers something else', async () => Response.json({ data: {} })],
    ['cannot be reached', async () => Promise.reject(new TypeError('network down'))],
  ])('hands back the long URL when the shortener %s', async (_, fetch) => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'load-ensemble', url: ENSEMBLE_URL })

    const reply = text(await call('get_shareable_url', { room }, fetch))

    expect(reply).toMatch(/http:\/\/localhost:5173\/\?spacewalkSessionURL=blob:/)
  })

  it('tells the Room as every reply does, without changing it', async () => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'load-ensemble', url: ENSEMBLE_URL })

    const reply = text(await call('get_shareable_url', { room }, shortenerDown))

    expect(reply).toContain('Viewer state (version 1):')
    expect(await env.ROOM.getByName(room).read()).toMatchObject({ version: 1 })
  })

  it('is refused when no ensemble is loaded', async () => {
    const room = await openRoom()

    const result = await call('get_shareable_url', { room })

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Error: No ensemble is loaded/)
  })

  it('is an error for a Room never opened', async () => {
    const result = await call('get_shareable_url', { room: 'JT89R774EC' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Error: No such Room as JT89R774EC/)
  })
})

// Written by igv-utils' BGZip.compressString, the full app's own writer. The block, whole: a url,
// locus, trace 12 of groupB, ribbon, a structure appearance and a camera with a projection.
const BLOCK_FROM_SPACEWALK =
  'blob:VVFdT8MwDPwved5H1w1G8wYIEAIJtEm8p6mXGdKkctKxbup_x2lhEn1o4jvf.dyeRUtWSLGPsQlyPoejqhsLM09mDi5AXXIRvsVEWK_bIORZ6D2xgN_5gmEDzteot1FRFDK_yfhZLy74g6sYLYpVUSyLfiIiKQ0v0LHDImf534wn8m0z4iZd75hDc3hXDix7R2DCeQcME7gKaBs7m8CxmoZUTgnL0jvuaZLuAwOWaDF2KbYSMlILnCHwqWNLcNs0oEg5DamhVNZuVIVteGbLo5Dr1Ir66x.Y_4JhcE8RdsoG4JEeXdziCcb2R140IoeR2Sxb_NJvjdJDnGx2NRHaW08b_t68xgEJKwxp63CPpFur6BJYqxpIvaLZR3RmgybF9eUn6JhuO38QcsmGDpKIh.2GM8v6NDfgmOMsjgPZDUucWJL.hyIDg0tkdsUA02wVmb_u._4H'
// The same block as a saved session file carries it, beside IGV and Juicebox blocks.
const WHOLE_SESSION_FROM_SPACEWALK =
  'blob:VVFdT.MwEPwvfi5tWnpwyduB4HQ6JFAr8YJ4cNxtuq1rR2unH1T57zd2AOnyEHtndmdn1xcVWm3oqO1OVRfViVWV2sTYhmoyoZPet5bGXpoJuUD7GkE4qpGy3nQhFZiNoAD_2RRwQ87v2Syjlqiq2c8C3.30G39wK6BlOS_L67IfqSho_ZfOUJjOUP7V47f4rh3wJl3vwHFzeNGOLLQjgXDeEWAhtyJZxrNN4BBdhRReCde1d8hpU90rB67Zcjwn21pVUTqCh4DTxE7oV9uSFu0MpYRaW7vQK.7CH0ieVHWbUtns_gNnn2DI6snCWttAaOnZxSV_0JD.iEEjw0xVjIvpJ_2MxWc7xfjHSBlvvSywb4xxYOEVhzR1uGcxndXybdjoPYl.4mYT2TULbpJdX2_JxHRb.4OqriHoKBWh2TqfRdGnvoEHHxd1yuQ5D_GBkvQeWhrKKhHsHABoSEXwN33f51fINObZ4f3f3oFtOzZU.1Nem_hjIBmo_h8-'
const SETTINGS_FROM_SPACEWALK =
  'blob:q1ZKSkzOTi_KL81LUbKqVipSsjLQUUoHk0lAshbIycvPzc8DSZZlFmcm5aQqWZUUlabqgNQagtUagtUagtSCDQrIScxLRdGQlphTDNFhoGcKMR9EJ4FpoL6i1LTUotS85NSg0pzUInx2wdxVCwA-'
const IGV_FROM_SPACEWALK = 'blob:q1YqKUpMzi5WsoqOrQUA'

/** The Room's viewer state once that block is loaded, the furniture aside. */
const LOADED = {
  ensemble: { url: ENSEMBLE_URL, groupKey: 'groupB', traceKey: '12', kind: null },
  renderStyle: 'ribbon',
  structureAppearance: {
    ballRadiusIndex: 7,
    stickRadiusIndex: 2,
    sticksVisible: false,
    pointSizeRadiusFraction: 0.01,
    pointOpacity: 0.5,
    colorRamp: 'viridis',
    isCircular: true,
  },
}

const FULL_APP = 'https://spacewalk.aidenlab.org/index.html'
const VIEWER = 'https://spacewalk-viewer.3dg.io/'

describe('load_session', () => {
  it('reads a URL from the full app, and says what it ignored', async () => {
    const room = await openRoom()
    const session = `${FULL_APP}?spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}&sessionURL=${IGV_FROM_SPACEWALK}&session=${IGV_FROM_SPACEWALK}`

    const reply = text(await call('load_session', { room, session }))

    expect(reply).toContain('The Hi-C map and the IGV tracks in this session were not loaded.')
    expect(reply).toContain('Applied, not shown yet — no viewer is open. Version 1.')
    expect(await stateOf(room)).toMatchObject(LOADED)
  })

  it('says only what the session held', async () => {
    const room = await openRoom()
    const session = `${FULL_APP}?spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}&sessionURL=${IGV_FROM_SPACEWALK}`

    const reply = text(await call('load_session', { room, session }))

    expect(reply).toContain('The IGV tracks in this session were not loaded.')
    expect(reply).not.toContain('Hi-C')
  })

  it('reads a URL from the Viewer, with its viewer settings', async () => {
    const room = await openRoom()
    const session = `${VIEWER}?spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}&viewerSettings=${SETTINGS_FROM_SPACEWALK}`

    const reply = text(await call('load_session', { room, session }))

    expect(reply).not.toContain('were not loaded')
    expect(reply).not.toContain('viewer settings')
    expect(await stateOf(room)).toMatchObject({
      ...LOADED,
      viewerSettings: {
        background: { r: 0, g: 0, b: 0 },
        gnomon: { visible: true, r: 1, g: 1, b: 1 },
        groundPlane: { visible: false, r: 0.5, g: 0.5, b: 0.5 },
        referenceRuler: { visible: true, r: 1, g: 0, b: 0 },
      },
    })
  })

  it('reads a bare session string, keeping the viewer settings and saying so', async () => {
    const room = await openRoom()
    await call('set_background_color', { room, color: 'lemon' })
    const before = (await stateOf(room)).viewerSettings

    const reply = text(await call('load_session', { room, session: ` ${BLOCK_FROM_SPACEWALK}\n` }))

    expect(reply).toContain('This session carries no viewer settings, so they stay as they were.')
    expect(await stateOf(room)).toMatchObject(LOADED)
    expect((await stateOf(room)).viewerSettings).toEqual(before)
  })

  it('reads a bare string holding a whole session file: the Spacewalk block only', async () => {
    const room = await openRoom()

    const reply = text(await call('load_session', { room, session: WHOLE_SESSION_FROM_SPACEWALK }))

    expect(reply).toContain('The Hi-C map and the IGV tracks in this session were not loaded.')
    expect(await stateOf(room)).toMatchObject(LOADED)
  })

  it('reads a URL whose parameters were percent-encoded, as old links were', async () => {
    const room = await openRoom()
    const session = `${FULL_APP}?spacewalkSessionURL=${encodeURIComponent(BLOCK_FROM_SPACEWALK)}`

    text(await call('load_session', { room, session }))

    expect(await stateOf(room)).toMatchObject(LOADED)
  })

  it('makes one version, so a Viewer draws the session once', async () => {
    const room = await openRoom()
    await call('load_session', { room, session: BLOCK_FROM_SPACEWALK })
    expect(await env.ROOM.getByName(room).read()).toMatchObject({ version: 1 })
  })

  it('forgets the kind of the ensemble before, and learns the new one from a Viewer', async () => {
    const room = await openRoom()
    const stub = env.ROOM.getByName(room)
    await stub.propose({ type: 'load-ensemble', url: 'https://example.org/before.sw' })
    await stub.learn(1, { kind: 'point-cloud' })

    await call('load_session', { room, session: BLOCK_FROM_SPACEWALK })
    expect(await stateOf(room)).toMatchObject({ ensemble: { kind: null } })

    await stub.learn(2, { kind: 'trace' })
    expect(await stateOf(room)).toMatchObject({ ensemble: { kind: 'trace' } })
  })

  it('takes each field on its own: a missing or malformed one falls back to its default', async () => {
    const room = await openRoom()
    await env.ROOM.getByName(room).propose({ type: 'step-ball-radius', direction: 'up' })
    const session = await writeSessionString({
      url: ENSEMBLE_URL,
      renderStyle: 'render-style-point-cloud',
      structureAppearance: { ballRadiusIndex: 40, stickRadiusIndex: 'thick', pointOpacity: 3, isCircular: true },
      cameraLightingRig: { position: { x: 1 } },
    })

    text(await call('load_session', { room, session }))

    expect(await stateOf(room)).toMatchObject({
      ensemble: { url: ENSEMBLE_URL, groupKey: null, traceKey: null, kind: null },
      renderStyle: 'ball-and-stick',
      structureAppearance: { ballRadiusIndex: 10, stickRadiusIndex: 5, pointOpacity: 0.375, isCircular: true },
    })
  })

  it('takes a malformed track coloring, or none, as no track coloring', async () => {
    const room = await openRoom()
    for (const trackColoring of [{ url: 'https://example.org/genes.bed' }, 'genes.bed', undefined]) {
      const session = await writeSessionString({ url: ENSEMBLE_URL, structureAppearance: { trackColoring } })
      text(await call('load_session', { room, session }))
      expect((await stateOf(room)).structureAppearance.trackColoring).toBeNull()
    }
  })

  it('takes viewer settings as the viewer page does: a section missing or malformed is its default', async () => {
    const room = await openRoom()
    const fixtures = { gnomon: { visible: true }, groundPlane: { visible: true } }
    await env.ROOM.getByName(room).propose({ type: 'set-viewer-settings', patch: fixtures })
    const settings = await writeSessionString({ background: { r: 0, g: 0, b: 0 }, gnomon: { visible: 'yes', r: 1, g: 1, b: 1 } })
    const session = `${VIEWER}?spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}&viewerSettings=${settings}`

    text(await call('load_session', { room, session }))

    const { background, gnomon, groundPlane } = (await stateOf(room)).viewerSettings
    expect(background).toEqual({ r: 0, g: 0, b: 0 })
    expect(gnomon.visible).toBe(false)
    expect(groundPlane.visible).toBe(false)
  })

  it('loads the session even when its viewer settings cannot be read, and says so', async () => {
    const room = await openRoom()
    const session = `${VIEWER}?spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}&viewerSettings=blob:nonsense`

    const reply = text(await call('load_session', { room, session }))

    expect(reply).toContain('The viewer settings in this session could not be read, so they stay as they were.')
    expect(await stateOf(room)).toMatchObject(LOADED)
  })

  describe('a short URL', () => {
    const redirect = (location: string): Fetch => async () =>
      new Response(null, { status: 302, headers: { Location: location } })

    it.each(['https://t.3dg.io/xyz', 'https://tinyurl.com/xyz'])('is followed from %s, by its redirect alone', async (short) => {
      const room = await openRoom()
      const asked: { url: string; init?: RequestInit }[] = []
      const session = `${FULL_APP}?spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}&sessionURL=${IGV_FROM_SPACEWALK}`

      const reply = text(
        await call('load_session', { room, session: short }, async (url, init) => {
          asked.push({ url, init })
          return redirect(session)(url, init)
        }),
      )

      expect(asked).toHaveLength(1)
      expect(asked[0].url).toBe(short)
      expect(asked[0].init?.redirect).toBe('manual')
      expect(reply).toContain('The IGV tracks in this session were not loaded.')
      expect(await stateOf(room)).toMatchObject(LOADED)
    })

    it('that leads nowhere is refused', async () => {
      const room = await openRoom()
      const result = await call('load_session', { room, session: 'https://t.3dg.io/gone' }, async () => new Response('', { status: 404 }))
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toMatch(/^Error: Could not follow the short URL/)
    })

    it('that cannot be reached is refused', async () => {
      const room = await openRoom()
      const result = await call('load_session', { room, session: 'https://t.3dg.io/xyz' }, async () => Promise.reject(new TypeError('down')))
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toMatch(/^Error: Could not follow the short URL/)
    })

    it('that leads somewhere with no session is refused', async () => {
      const room = await openRoom()
      const result = await call('load_session', { room, session: 'https://t.3dg.io/xyz' }, redirect('https://example.org/'))
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toMatch(/^Error: That URL carries no Spacewalk session/)
    })
  })

  describe('a full-app session with checked IGV tracks', () => {
    const SUBCOMPARTMENTS = {
      name: 'A673 subcompartments',
      url: 'https://encode-public.s3.amazonaws.com/2023/02/28/72e6b3d3/ENCFF037QTG.bed.gz',
    }
    const SEQUENCE = { type: 'sequence', order: -9007199254740991 }

    /** A full-app Share URL whose Spacewalk block checks these ids, beside this IGV session. */
    async function fullAppUrl(igvPanelState: unknown, igv: unknown): Promise<string> {
      const block = await writeSessionString({ url: ENSEMBLE_URL, igvPanelState })
      return `${FULL_APP}?spacewalkSessionURL=${block}&sessionURL=${await writeSessionString(igv)}`
    }

    it('colors the ensemble by the checked subcompartment BED', async () => {
      const room = await openRoom()
      // The index counts igv's track views, the sequence track among them, so it is not a place in `tracks`.
      const session = await fullAppUrl(['A673 subcompartments|1'], {
        genome: 'hg38',
        tracks: [SEQUENCE, { ...SUBCOMPARTMENTS, type: 'annotation', format: 'bed' }],
      })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(SUBCOMPARTMENTS)
      expect(reply).toContain('Colored from A673 subcompartments.')
    })

    it('colors by the first of two checked tracks, and names the other', async () => {
      const room = await openRoom()
      const peaks = { name: 'CTCF peaks', url: 'https://example.org/ctcf.bed', type: 'annotation' }
      const session = await fullAppUrl(['A673 subcompartments|2', 'CTCF peaks|1'], {
        tracks: [SEQUENCE, peaks, { ...SUBCOMPARTMENTS, type: 'annotation' }],
      })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(SUBCOMPARTMENTS)
      expect(reply).toContain('Colored from A673 subcompartments.')
      expect(reply).toContain('Other checked tracks were not used: CTCF peaks.')
    })

    it.each([
      ['named by its format', { format: 'bigwig', url: 'https://example.org/signal.bw' }, 'bigwig'],
      ['known by its file name', { url: 'https://example.org/signal.bigWig?x=1' }, 'bigwig'],
      ['a bigBed', { url: 'https://example.org/genes.bb', format: 'bigbed' }, 'bigbed'],
    ])('sets no track coloring for a checked track Spacewalk cannot read: %s', async (_, track, format) => {
      const room = await openRoom()
      const session = await fullAppUrl(['Signal|1'], { tracks: [SEQUENCE, { name: 'Signal', type: 'wig', ...track }] })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toBeNull()
      expect(reply).toContain(`Signal can't color the ensemble here: ${format}.`)
      expect(reply).not.toContain('Colored from')
    })

    it('sets no track coloring when none is checked, and lists the tracks not loaded', async () => {
      const room = await openRoom()
      const session = await fullAppUrl('none', { tracks: [SEQUENCE, SUBCOMPARTMENTS] })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toBeNull()
      expect(reply).not.toContain('Colored from')
      expect(reply).toContain(`The IGV tracks in this session were not loaded: A673 subcompartments (${SUBCOMPARTMENTS.url}).`)
    })

    it('says which checked tracks are not in the IGV session', async () => {
      const room = await openRoom()
      const session = await fullAppUrl(['Gone|1', 'A673 subcompartments|2'], { tracks: [SEQUENCE, SUBCOMPARTMENTS] })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(SUBCOMPARTMENTS)
      expect(reply).toContain('Checked tracks not in the IGV session, so not used: Gone.')
    })

    it.each([
      ['a URL to a session file', 'https://example.org/igv-session.json', 'it is a URL to a session file, which is not fetched'],
      ['unreadable', 'blob:nonsense', 'it could not be read'],
    ])('says it could not follow the checked tracks when the IGV part is %s', async (_, igv, why) => {
      const room = await openRoom()
      const block = await writeSessionString({ url: ENSEMBLE_URL, igvPanelState: ['A673 subcompartments|1'] })

      const reply = text(await call('load_session', { room, session: `${FULL_APP}?spacewalkSessionURL=${block}&sessionURL=${igv}` }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toBeNull()
      expect(reply).toContain(`The checked IGV tracks could not be followed to color the ensemble: ${why}.`)
    })

    it('sets no track coloring when the session has no IGV part', async () => {
      const room = await openRoom()
      const block = await writeSessionString({ url: ENSEMBLE_URL, igvPanelState: ['A673 subcompartments|1'] })

      const reply = text(await call('load_session', { room, session: `${FULL_APP}?spacewalkSessionURL=${block}` }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toBeNull()
      expect(reply).not.toContain('IGV')
    })

    it('reads a saved session file, whose IGV part sits beside the Spacewalk block', async () => {
      const room = await openRoom()
      const session = await writeSessionString({
        spacewalk: { url: ENSEMBLE_URL, igvPanelState: ['A673 subcompartments|1'] },
        igv: { tracks: [SEQUENCE, SUBCOMPARTMENTS] },
      })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(SUBCOMPARTMENTS)
      expect(reply).toContain('Colored from A673 subcompartments.')
    })

    it.each([
      ['a list of names', ['A673 subcompartments']],
      ['one name', 'A673 subcompartments'],
    ])('resolves a legacy session, which stores %s, by name', async (_, igvPanelState) => {
      const room = await openRoom()
      const session = await fullAppUrl(igvPanelState, { tracks: [SEQUENCE, SUBCOMPARTMENTS] })

      text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(SUBCOMPARTMENTS)
    })

    it('reads a legacy session as the full app does: the first track of each name, once', async () => {
      const room = await openRoom()
      const second = { name: 'A673 subcompartments', url: 'https://example.org/second.bed' }
      const session = await fullAppUrl(['A673 subcompartments', 'A673 subcompartments'], { tracks: [SUBCOMPARTMENTS, second] })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(SUBCOMPARTMENTS)
      expect(reply).not.toContain('Other checked tracks')
    })

    it('ignores a bare name among name|index ids, as the full app does', async () => {
      const room = await openRoom()
      const peaks = { name: 'CTCF peaks', url: 'https://example.org/ctcf.bed' }
      const session = await fullAppUrl(['CTCF peaks', 'A673 subcompartments|2'], { tracks: [SEQUENCE, peaks, SUBCOMPARTMENTS] })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(SUBCOMPARTMENTS)
      expect(reply).not.toContain('CTCF peaks,')
      expect(reply).not.toContain('Other checked tracks')
    })

    it('tells apart checked tracks of the same name by their order', async () => {
      const room = await openRoom()
      const first = { name: 'Peaks', url: 'https://example.org/first.bed' }
      const second = { name: 'Peaks', url: 'https://example.org/second.bed' }
      const session = await fullAppUrl(['Peaks|4', 'Peaks|2'], { tracks: [SEQUENCE, first, SUBCOMPARTMENTS, second] })

      const reply = text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(second)
      expect(reply).toContain('Other checked tracks were not used: Peaks.')
    })

    it('finds a track whose name holds a bar', async () => {
      const room = await openRoom()
      const track = { name: 'H3K27ac | A673', url: 'https://example.org/h3k27ac.bed' }
      const session = await fullAppUrl(['H3K27ac | A673|1'], { tracks: [SEQUENCE, track] })

      text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual(track)
    })

    it.each([
      ['a BED known by its gzipped file name', 'https://example.org/genes.bed.gz', undefined],
      ['a bedGraph known by its format', 'https://example.org/signal.txt', 'bedgraph'],
      ['a bedGraph known by its file name', 'https://example.org/signal.bdg', undefined],
      ['a narrowPeak, which Spacewalk reads as BED', 'https://example.org/peaks.narrowPeak.gz', undefined],
      ['a file whose name tells no format', 'https://www.encodeproject.org/files/ENCFF037QTG/@@download', undefined],
    ])('colors by %s', async (_, url, format) => {
      const room = await openRoom()
      const session = await fullAppUrl(['Signal|0'], { tracks: [{ name: 'Signal', url, format }] })

      text(await call('load_session', { room, session }))

      expect((await stateOf(room)).structureAppearance.trackColoring).toEqual({ name: 'Signal', url })
    })
  })

  it('reads back what get_shareable_url wrote', async () => {
    const room = await openRoom()
    await call('load_session', { room, session: `${VIEWER}?spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}&viewerSettings=${SETTINGS_FROM_SPACEWALK}` })
    await env.ROOM.getByName(room).propose({ type: 'set-track-coloring', url: 'https://example.org/genes.bed', name: 'Genes' })
    const before = await stateOf(room)
    const { url } = shareableUrlIn(text(await call('get_shareable_url', { room }, shortenerDown)))

    const other = await openRoom()
    text(await call('load_session', { room: other, session: url.toString() }))

    expect(await stateOf(other)).toEqual(before)
  })

  it.each([
    ['a session URL meant to be fetched, as a parameter', `${FULL_APP}?spacewalkSessionURL=https://example.org/s.json`, /^Error: Spacewalk does not fetch a session from a URL/],
    ['a session URL meant to be fetched, bare', 'https://example.org/s.json', /^Error: That URL carries no Spacewalk session/],
    ['a URL with only an IGV session', `${FULL_APP}?sessionURL=${IGV_FROM_SPACEWALK}`, /^Error: That URL carries no Spacewalk session/],
    ['a launch URL with a file', `${FULL_APP}?file=https://example.org/a.sw`, /load_ensemble/],
    ['a launch URL with a file beside a session, where the file wins', `${FULL_APP}?file=https://example.org/a.sw&spacewalkSessionURL=${BLOCK_FROM_SPACEWALK}`, /load_ensemble/],
    ['a string that is no session', 'hello', /^Error: That is neither a shareable URL nor a session string/],
    ['a session string that cannot be read', 'blob:nonsense', /^Error: That session string could not be read/],
  ])('refuses %s, leaving the Room alone', async (_, session, message) => {
    const room = await openRoom()

    const result = await call('load_session', { room, session })

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(message)
    expect(result.content[0].text).toContain('Viewer state (version 0):')
    expect(await env.ROOM.getByName(room).read()).toMatchObject({ version: 0 })
  })

  it('refuses a session with no ensemble in it', async () => {
    const room = await openRoom()
    const result = await call('load_session', { room, session: IGV_FROM_SPACEWALK })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Error: That session names no ensemble/)
  })

  it('is an error for a Room never opened', async () => {
    const result = await call('load_session', { room: 'JT89R774EC', session: BLOCK_FROM_SPACEWALK })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Error: No such Room as JT89R774EC/)
  })
})

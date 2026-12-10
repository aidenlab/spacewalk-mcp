import { describe, expect, it } from 'vitest'
import type { Proposal } from '@aidenlab/spacewalk-remote/protocol'
import { phraseNews } from '../src/reply.ts'
import type { News } from '../src/room.ts'
import { emptyViewerState } from '../src/viewerState.ts'

function byHand(...proposals: Proposal[]): News[] {
  return proposals.map((proposal, i) => ({ type: 'hand', version: i + 1, proposal }))
}

describe('the changes the model did not cause', () => {
  it('are phrased plainly, in the order they happened', () => {
    const news = byHand(
      { type: 'set-render-style', style: 'ribbon' },
      { type: 'select-trace', key: '12' },
    )
    expect(phraseNews(news)).toBe('switched to ribbon; stepped to trace 12')
  })

  it('include a Viewer failing to draw a version', () => {
    const news: News[] = [{ type: 'failure', version: 4, reason: 'could not fetch the ensemble' }]
    expect(phraseNews(news)).toBe('a Viewer failed to draw version 4: could not fetch the ensemble')
  })

  it('are nothing when nothing happened', () => {
    expect(phraseNews([])).toBe('')
  })

  it.each<[Proposal, string]>([
    [{ type: 'load-ensemble', url: 'https://example.com/a.sw' }, 'loaded the ensemble https://example.com/a.sw'],
    [{ type: 'select-ensemble-group', key: 'g2' }, 'chose ensemble group g2'],
    [{ type: 'set-render-style', style: 'ball-and-stick' }, 'switched to ball-and-stick'],
    [{ type: 'step-ball-radius', direction: 'down' }, 'made the balls smaller'],
    [{ type: 'step-stick-radius', direction: 'up' }, 'made the sticks thicker'],
    [{ type: 'step-stick-radius', direction: 'down' }, 'made the sticks thinner'],
    [{ type: 'adjust-background', direction: 'darker' }, 'made the background darker'],
    [
      { type: 'set-track-coloring', url: 'https://example.com/genes.bed', name: 'Genes' },
      'colored the structure by the track Genes',
    ],
    [{ type: 'clear-track-coloring' }, 'cleared the track coloring'],
    [
      {
        type: 'load-session',
        ensemble: { url: 'https://example.com/a.sw', groupKey: null, traceKey: null },
        renderStyle: 'ribbon',
        structureAppearance: emptyViewerState().structureAppearance,
        viewerSettings: {},
        camera: null,
      },
      'loaded a session of the ensemble https://example.com/a.sw',
    ],
    [
      { type: 'set-structure-appearance', patch: { sticksVisible: false, ballRadiusIndex: 3 } },
      'hid the sticks; set the ball radius to step 3',
    ],
    [
      { type: 'set-structure-appearance', patch: { colorRamp: 'viridis', isCircular: true } },
      'changed the color ramp to viridis; drew the genome as circular',
    ],
    [
      { type: 'set-structure-appearance', patch: { pointOpacity: 0.5, pointSizeRadiusFraction: null } },
      'set the point opacity to 0.5; reset the point size',
    ],
    [
      { type: 'set-viewer-settings', patch: { background: { r: 0, g: 0, b: 0 }, gnomon: { visible: true } } },
      'changed the background to #000000; showed the axes',
    ],
    [
      { type: 'set-viewer-settings', patch: { groundPlane: { visible: false }, referenceRuler: { r: 1, g: 1, b: 1 } } },
      'hid the ground plane; changed the reference ruler color to #ffffff',
    ],
  ])('phrase %j', (proposal, phrase) => {
    expect(phraseNews(byHand(proposal))).toBe(phrase)
  })
})

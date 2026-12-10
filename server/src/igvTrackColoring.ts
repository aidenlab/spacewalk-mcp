/**
 * A full-app session's track coloring, followed from its pointer. The full app saves the IGV tracks
 * a person ticked as `igvPanelState` in the Spacewalk block, and the tracks themselves only in the
 * IGV part; this turns the first ticked track into the Room's track coloring (#83, spacewalk ADR
 * 0001). The shapes are spacewalk's `materialProviderController.js` and igv.js's session JSON.
 */
import { TrackColoring } from '@aidenlab/spacewalk-remote/protocol'

/** The track coloring a full-app session holds, and what to tell the model about it. */
export interface IgvTrackColoring {
  trackColoring: TrackColoring | null
  notes: string[]
}

/** A track of an igv.js session that names a file: what track coloring needs, and the file's format. */
interface SessionTrack extends TrackColoring {
  format: string | null
}

/** The formats Spacewalk reads a track file in: plain-text BED or bedGraph, gzipped or not. */
const READABLE_FORMATS = ['bed', 'bedgraph']

/** File extensions as igv.js reads them, where the format has another name. */
const FORMAT_OF_EXTENSION: Record<string, string> = { bw: 'bigwig', bb: 'bigbed', bdg: 'bedgraph' }

/**
 * The track coloring of `igvPanelState` (`'none'`, ticked ids `name|index`, or a legacy name or
 * names) over `igvSession`, igv.js's session JSON.
 */
export function readIgvTrackColoring(igvPanelState: unknown, igvSession: unknown): IgvTrackColoring {
  const [first, ...others] = checkedTracks(igvPanelState, igvSession)
  if (first === undefined) return { trackColoring: null, notes: [] }
  // Track coloring holds one track.
  const unused = others.length > 0 ? [`Other checked tracks were not used: ${others.map(({ name }) => name).join(', ')}.`] : []
  if (first.format === null || !READABLE_FORMATS.includes(first.format)) {
    const format = first.format ?? 'a format it cannot tell'
    return { trackColoring: null, notes: [`${first.name} can't color the ensemble here: ${format}.`, ...unused] }
  }
  return { trackColoring: { url: first.url, name: first.name }, notes: [`Colored from ${first.name}.`, ...unused] }
}

/** The tracks of an igv.js session that name a file, as `name (url)`, for the model to load if asked. */
export function listIgvTracks(igvSession: unknown): string[] {
  return sessionTracks(igvSession).map(({ name, url }) => `${name} (${url})`)
}

/**
 * The ticked tracks, in the order ticked; one not in the session is dropped. A track is found by
 * name: the index of a `name|index` id counts igv's track views, the sequence track among them, so it
 * is no place in the session's tracks. Among ticked ids of one name, though, the lower index is the
 * earlier track of that name. A legacy id is a bare name, and stands for the first track of it.
 */
function checkedTracks(igvPanelState: unknown, igvSession: unknown): SessionTrack[] {
  const ids = (Array.isArray(igvPanelState) ? igvPanelState : [igvPanelState])
    .filter((id): id is string => typeof id === 'string' && id !== 'none')
    .map(readId)
  const tracks = sessionTracks(igvSession)
  return ids.flatMap(({ name, index }) => {
    const rank = ids.filter((other) => other.name === name && other.index < index).length
    const track = tracks.filter((candidate) => candidate.name === name)[rank]
    return track ? [track] : []
  })
}

/** A ticked id as its name and index; a legacy bare name has index 0. */
function readId(id: string): { name: string; index: number } {
  const match = /^(.*)\|(\d+)$/.exec(id)
  return match ? { name: match[1], index: Number(match[2]) } : { name: id, index: 0 }
}

/** The tracks of an igv.js session that name a file by URL. */
function sessionTracks(igvSession: unknown): SessionTrack[] {
  const tracks = (igvSession as { tracks?: unknown } | null)?.tracks
  if (!Array.isArray(tracks)) return []
  return tracks.flatMap((track) => {
    const read = TrackColoring.safeParse(track)
    if (!read.success) return []
    const { url, name } = read.data
    const { format } = track as { format?: unknown }
    return [{ url, name, format: typeof format === 'string' ? format.toLowerCase() : formatOfUrl(url) }]
  })
}

/** A track file's format from its name, as igv.js infers one: past any `.gz`; null when it has none. */
function formatOfUrl(url: string): string | null {
  const path = url.split(/[?#]/)[0].toLowerCase().replace(/\.b?gz$/, '')
  const extension = /\.([a-z0-9]+)$/.exec(path)?.[1]
  if (extension === undefined) return null
  return FORMAT_OF_EXTENSION[extension] ?? extension
}

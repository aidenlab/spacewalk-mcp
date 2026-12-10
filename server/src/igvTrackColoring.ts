/**
 * A full-app session's track coloring, followed from its pointer. The full app saves the IGV tracks
 * a person checked as `igvPanelState` in the Spacewalk block, and the tracks themselves only in the
 * IGV part; this turns the first checked track into the Room's track coloring (#83, spacewalk ADR
 * 0001). The shapes are spacewalk's `materialProviderController.js` and igv.js's session JSON.
 */
import { TrackColoring } from '@aidenlab/spacewalk-remote/protocol'

/** The IGV part of a session: igv.js's session JSON, or why it was not read. */
export type IgvPart = { session: unknown } | { unread: string }

/** The track coloring a full-app session holds, and what to tell the model about it. */
export interface IgvTrackColoring {
  trackColoring: TrackColoring | null
  notes: string[]
}

/** A track of an igv.js session that names a file: what track coloring needs, and the file's format. */
interface SessionTrack extends TrackColoring {
  format: string | null
}

/**
 * The formats igv.js knows that Spacewalk cannot color from. Spacewalk reads any plain-text BED or
 * bedGraph, whatever igv calls it (narrowPeak, say), and a file it cannot read is a failed draw, so
 * only these are refused here.
 */
const UNREADABLE_FORMATS = new Set(['bigwig', 'bigbed', 'bam', 'cram', 'tdf', 'wig', 'vcf', 'gff', 'gff3', 'gtf', 'seg', 'bedpe', 'interact', 'hic'])

/** File extensions as igv.js reads them, where the format has another name. */
const FORMAT_OF_EXTENSION: Record<string, string> = { bw: 'bigwig', bb: 'bigbed', bdg: 'bedgraph' }

/**
 * The track coloring of `igvPanelState` (`'none'`, checked ids `name|index`, or a legacy name or
 * names) over the IGV part; none when the session has no IGV part.
 */
export function readIgvTrackColoring(igvPanelState: unknown, igvPart: IgvPart | undefined): IgvTrackColoring {
  const ids = checkedIds(igvPanelState)
  if (ids.length === 0 || igvPart === undefined) return { trackColoring: null, notes: [] }
  if ('unread' in igvPart) {
    return { trackColoring: null, notes: [`The checked IGV tracks could not be followed to color the ensemble: ${igvPart.unread}.`] }
  }
  const { found, missing } = checkedTracks(ids, igvPart.session)
  const [first, ...others] = found
  const notes = missing.length > 0 ? [`Checked tracks not in the IGV session, so not used: ${missing.join(', ')}.`] : []
  if (first === undefined) return { trackColoring: null, notes }
  // Track coloring holds one track.
  if (others.length > 0) notes.push(`Other checked tracks were not used: ${others.map(({ name }) => name).join(', ')}.`)
  if (first.format !== null && UNREADABLE_FORMATS.has(first.format)) {
    return { trackColoring: null, notes: [`${first.name} can't color the ensemble here: ${first.format}.`, ...notes] }
  }
  return { trackColoring: { url: first.url, name: first.name }, notes: [`Colored from ${first.name}.`, ...notes] }
}

/** The tracks of an igv.js session that name a file, as `name (url)`, for the model to load if asked. */
export function listIgvTracks(igvSession: unknown): string[] {
  return sessionTracks(igvSession).map(({ name, url }) => `${name} (${url})`)
}

/** A checked id: a track's name, and its place among igv's track views; null for a legacy bare name. */
interface CheckedId {
  name: string
  index: number | null
}

/**
 * The checked ids, read as the full app restores them: when any is `name|index`, only those count;
 * otherwise they are legacy bare names, each counted once.
 */
function checkedIds(igvPanelState: unknown): CheckedId[] {
  const ids = (Array.isArray(igvPanelState) ? igvPanelState : [igvPanelState]).filter(
    (id): id is string => typeof id === 'string' && id !== 'none',
  )
  if (ids.some((id) => id.includes('|'))) {
    return ids.flatMap((id) => {
      const match = /^(.*)\|(\d+)$/.exec(id)
      return match ? [{ name: match[1], index: Number(match[2]) }] : []
    })
  }
  return [...new Set(ids)].map((name) => ({ name, index: null }))
}

/**
 * The checked tracks, in the order checked, and the names of those not in the session. A track is
 * found by name: the index of a `name|index` id counts igv's track views, the sequence track among
 * them, so it is no place in the session's tracks. Among checked ids of one name, though, the lower
 * index is the earlier track of that name. A legacy name stands for the first track of it.
 */
function checkedTracks(ids: CheckedId[], igvSession: unknown): { found: SessionTrack[]; missing: string[] } {
  const tracks = sessionTracks(igvSession)
  const found: SessionTrack[] = []
  const missing: string[] = []
  for (const { name, index } of ids) {
    const rank = index === null ? 0 : ids.filter((other) => other.name === name && (other.index ?? 0) < index).length
    const track = tracks.filter((candidate) => candidate.name === name)[rank]
    if (track) found.push(track)
    else missing.push(name)
  }
  return { found, missing }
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

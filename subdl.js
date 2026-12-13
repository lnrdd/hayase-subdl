// SubDL subtitle extension for Hayase (unofficial, untested inside Hayase itself).
// Searches api.subdl.com, downloads the ZIP, extracts one subtitle file,
// converts it to UTF-8 and hands it to Hayase as a data: URL.

const API = 'https://api.subdl.com/api/v1/subtitles'
const DL = 'https://dl.subdl.com'

// SubDL language code -> code Hayase expects on results
const COUNTRY = {
  AR: 'SA', EN: 'US', FR: 'FR', ES: 'ES', PT: 'PT', BR_PT: 'BR',
  TR: 'TR', ID: 'ID', RU: 'RU', IT: 'IT', DE: 'DE', FA: 'IR', JA: 'JP'
}

// Legacy encodings to try if the file is not valid UTF-8
const FALLBACK_ENCODING = { AR: 'windows-1256', FA: 'windows-1256', TR: 'windows-1254', RU: 'windows-1251' }

const SUB_EXT = /\.(srt|ass|ssa|vtt)$/i

function u16 (v, o) { return v.getUint16(o, true) }
function u32 (v, o) { return v.getUint32(o, true) }

// Minimal ZIP reader: returns [{ name, method, data }] for subtitle files only
async function readZip (buffer) {
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)

  // find End Of Central Directory record
  let eocd = -1
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--) {
    if (u32(view, i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('Downloaded file is not a valid ZIP.')

  const count = u16(view, eocd + 10)
  let p = u32(view, eocd + 16)
  const entries = []
  const nameDecoder = new TextDecoder('utf-8')

  for (let n = 0; n < count; n++) {
    if (u32(view, p) !== 0x02014b50) break
    const method = u16(view, p + 10)
    const compSize = u32(view, p + 20)
    const nameLen = u16(view, p + 28)
    const extraLen = u16(view, p + 30)
    const commentLen = u16(view, p + 32)
    const localOffset = u32(view, p + 42)
    const name = nameDecoder.decode(bytes.subarray(p + 46, p + 46 + nameLen))
    p += 46 + nameLen + extraLen + commentLen

    if (!SUB_EXT.test(name)) continue

    const lNameLen = u16(view, localOffset + 26)
    const lExtraLen = u16(view, localOffset + 28)
    const start = localOffset + 30 + lNameLen + lExtraLen
    entries.push({ name, method, raw: bytes.subarray(start, start + compSize) })
  }
  return entries
}

async function inflate (entry) {
  if (entry.method === 0) return entry.raw
  if (entry.method !== 8) throw new Error('Unsupported ZIP compression method.')
  const stream = new Blob([entry.raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function decodeText (bytes, lang) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '')
  } catch {
    return new TextDecoder(FALLBACK_ENCODING[lang] || 'windows-1252').decode(bytes)
  }
}

// Pick the file inside the ZIP that matches the episode (for season packs)
function pickEntry (entries, episode) {
  if (entries.length === 1) return entries[0]
  const re = new RegExp(`(?:^|[^0-9])0*${episode}(?:[^0-9]|$)`)
  const matches = entries.filter(e => re.test(e.name.replace(/\d{3,4}p|x26[45]|h26[45]/gi, '')))
  const pool = matches.length ? matches : entries
  return pool.find(e => /\.srt$/i.test(e.name)) || pool[0]
}

async function toDataUrl (query, link, lang) {
  const res = await query.fetch(link)
  if (!res.ok) return null
  const entries = await readZip(await res.arrayBuffer())
  if (!entries.length) return null
  const entry = pickEntry(entries, query.episode)
  const text = decodeText(await inflate(entry), lang)
  return 'data:text/plain;charset=utf-8,' + encodeURIComponent(text)
}

export default new class extends SubtitleSource {
  async test () {
    const res = await fetch('https://api.subdl.com/')
    if (res.status >= 500) throw new Error('SubDL is currently unavailable. Try again later.')
    return true
  }

  async single (query, options = {}) {
    if (!options.apiKey) {
      throw new Error('SubDL API key is missing. Add it in this extension\'s settings (get one at subdl.com, Account settings).')
    }

    const lang = String(options.language || 'AR').toUpperCase()
    const max = Math.max(1, Math.min(Number(options.maxResults) || 3, 6))
    const isMovie = query.media?.format === 'MOVIE'
    const title = query.titles?.find(Boolean)
    if (!title) return undefined

    const params = new URLSearchParams({
      api_key: options.apiKey,
      film_name: title,
      languages: lang,
      type: isMovie ? 'movie' : 'tv',
      subs_per_page: '30'
    })
    if (!isMovie) params.set('episode_number', String(query.episode))

    const res = await query.fetch(`${API}?${params}`)
    if (!res.ok) throw new Error(`SubDL returned an error (${res.status}). Check your API key.`)
    const data = await res.json()
    if (!data.status) throw new Error(data.error || 'SubDL could not complete the search.')

    let subs = (data.subtitles || []).filter(s => s.url)
    if (!isMovie) {
      // prefer exact-episode matches, then season packs (episode 0 / null)
      const exact = subs.filter(s => Number(s.episode) === Number(query.episode))
      subs = exact.length ? exact : subs
    }

    const out = []
    for (const s of subs.slice(0, max)) {
      try {
        const url = await toDataUrl(query, DL + s.url, lang)
        if (url) out.push({ url, language: COUNTRY[lang] || 'US' })
      } catch (e) {
        // skip broken archives, keep trying the rest
      }
    }
    return out.length ? out : undefined
  }
}()

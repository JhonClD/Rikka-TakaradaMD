// plugins/tioanime-notify.js — v4.0 centralizado
//
// Notificador automático de nuevos episodios — TioAnime (SUB) + LatAnime (LAT/ESP)

import axios        from 'axios'
import { generateWAMessageFromContent, getDevice } from 'baileys';
import * as cheerio from 'cheerio'
import fs           from 'fs'
import path         from 'path'
import { DATA_DIR, TEMP_VIDEOS_DIR } from '../src/funcion/paths.js';
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import https        from 'https'
import { File as MegaFile } from 'megajs'
import { listFiles, getFileMetadata } from 'better-gdrive'
import jpegThumbnailLibrary from '../src/libraries/jpeg-thumbnail.cjs'
import { compressDw4 } from '../src/libraries/dw4-compress.js'
import { downloadVoeWithMirrorFailover, isKnownVoeMirrorUrl, parseVoeUrl } from './voe-dl.js'

// ─── Constantes ───────────────────────────────────────────────────────────────

const TIOANIME_URL           = 'https://tioanime.com'
const LATANIME_URL            = 'https://latanime.org'
const ANILIST_URL             = 'https://graphql.anilist.co'
const DEFAULT_GOOGLE_DRIVE_PUBLIC_FOLDERS = [
  'https://drive.google.com/drive/folders/16P6jS_Ibr9FoEdYP2tEfxu7pLDWvLhFV',
  'https://drive.google.com/drive/folders/1Gk2Z2HFS5m8hY8GgFDQUzgl0jTI0oIrJ',
]
const GOOGLE_DRIVE_PUBLIC_FOLDERS = String(process.env.GOOGLE_DRIVE_PUBLIC_FOLDER || DEFAULT_GOOGLE_DRIVE_PUBLIC_FOLDERS.join(','))
  .split(',')
  .map(value => value.trim())
  .filter(Boolean)
const CENTRAL_CHAT_ID         = process.env.TIO_CENTRAL_CHAT_ID || '120363410712581446@g.us'
const ERROR_OWNER_JID         = process.env.TIO_ERROR_OWNER_JID || '51925092348@s.whatsapp.net'
const httpCache = new Map()

class NotModified extends Error {
  constructor(url) {
    super(`304 Not Modified: ${url}`)
    this.name = 'NotModified'
  }
}

// [CORRECCIÓN 1] Crear carpeta 'database' para no perder datos al reiniciar
const DB_DIR = DATA_DIR
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true })

const SEEN_FILE              = path.join(DB_DIR, 'tioanime_seen.json')
const STATE_FILE             = path.join(DB_DIR, 'tioanime_state.json')

const CHECK_INTERVAL_DEFAULT = 3         // minutos
const CHECK_INTERVAL_SECONDS = CHECK_INTERVAL_DEFAULT * 60
const MIN_INTERVAL_SECONDS   = 15
const MAX_INTERVAL_SECONDS   = 3600
const QUEUE_DELAY            = 90_000    // ms entre ítems de cola (90 seg)
const DL_TIMEOUT             = 3 * 60 * 60 * 1000
const MIN_EPISODE_SIZE_BYTES = 5 * 1024 * 1024

// [MEJORA VELOCIDAD] megajs descarga por bloques y conexiones paralelas.
// Se puede ajustar con MEGA_MAX_CONNECTIONS; se limita para no saturar Mega ni el bot.
const MEGA_MAX_CONNECTIONS   = Math.min(Math.max(Number(process.env.MEGA_MAX_CONNECTIONS) || 16, 4), 32)
const MEGA_CHUNK_SIZE        = 1024 * 1024 // máximo documentado por megajs: 1 MB
const MF_HILOS               = 8   // hilos para descarga por rangos en MediaFire
const MF_MIN_SIZE_PARALELO   = 5 * 1024 * 1024 // no vale la pena paralelizar archivos < 5MB

const TIO_SERVIDORES = ['yourupload', 'voe', 'mega']
const LAT_SERVIDORES = ['mediafire', 'mega', 'voe']

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16 })

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const HEADERS = {
  'User-Agent'     : UA,
  'Accept'         : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
}

// ─── Estado global ────────────────────────────────────────────────────────────

global.tioActiveChats  = global.tioActiveChats  || new Map()
global.tioEpisodeQueue = global.tioEpisodeQueue || []
global.tioQueueRunning = global.tioQueueRunning || false
global.tioConn         = global.tioConn         || null
global.tioQueuedIds    = global.tioQueuedIds    || new Set()
global.tioCheckingChats = global.tioCheckingChats || new Set()
global.tioCentralTimer  = global.tioCentralTimer  || null
global.tioCentralTimerInterval = global.tioCentralTimerInterval || 0
global.tioAnimeCoverCache = global.tioAnimeCoverCache || new Map()
global.tioAnimeCoverNegTime = global.tioAnimeCoverNegTime || new Map()
global.tioDriveCoverFiles = global.tioDriveCoverFiles || null
global.tioDriveCoverFilesAt = global.tioDriveCoverFilesAt || 0
global.tioDriveCoverWarned = global.tioDriveCoverWarned || false
global.tioLastCheckAt     = global.tioLastCheckAt     || 0
global.tioNextCheckAt     = global.tioNextCheckAt     || 0
global.tioCheckCount      = global.tioCheckCount      || 0
global.tioCurrentJob      = global.tioCurrentJob      || null
global.tioLastSent        = global.tioLastSent        || null
global.tioSourceStatus    = global.tioSourceStatus    || {
  tioanime: { status: 'pendiente', count: 0, at: 0, error: null },
  latanime: { status: 'pendiente', count: 0, at: 0, error: null },
}

// Socket vivo: main.js guarda el socket actual en global.conn y lo reemplaza
// por uno nuevo en cada reconexión. global.tioConn es solo un respaldo que se
// actualiza cuando llega un mensaje o arranca el sondeo, así que tras una
// reconexión silenciosa puede seguir apuntando al socket viejo ya cerrado:
// el bot se ve "conectado" pero cada envío de tioanime falla con
// "Connection Closed" (27 nov 2026). Resolver el socket en cada envío.
//
// Pero resolverlo no basta: enviarEpisodio tarda minutos (descarga +
// compresión 360p) y el socket puede caerse EN MEDIO del trabajo; el `conn`
// capturado al inicio queda muerto y todos los envíos fallan (28 nov 2026,
// ep. 8 Zombie Sagashitemasu). Por eso cada envío resuelve el socket vivo
// en ese momento (enviarConReintento) y verifica que el WebSocket esté
// realmente abierto, no solo que exista `sendMessage`.
function socketSirve(sock) {
  if (!sock || typeof sock.sendMessage !== 'function') return false
  const ws = sock.ws
  if (ws) {
    // main.js usa `ws.isOpen` en su watchdog de salud para lo mismo.
    if (typeof ws.isOpen === 'boolean') return ws.isOpen
    if (typeof ws.readyState === 'number') return ws.readyState === 1
  }
  return true
}

function socketVivo() {
  const actual = global.conn
  if (socketSirve(actual)) return actual
  const respaldo = global.tioConn
  if (socketSirve(respaldo)) return respaldo
  return null
}

const ES_ERROR_CONEXION = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required|connection lost|websocket.*closed|not connected/i
// 4 intentos en ~100 s: cubre la caída, el ciclo del watchdog de salud
// (60 s) y la reconexión. Cada intento resuelve el socket vivo de nuevo.
const REINTENTO_ESPERAS_MS = [0, 10_000, 30_000, 60_000]
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// Envía resolviendo el socket vivo en cada intento y reintentando solo los
// errores de conexión. Los demás errores se lanzan de inmediato.
async function enviarConReintento(chatId, contenido, opts) {
  let ultimoError = null
  for (let i = 0; i < REINTENTO_ESPERAS_MS.length; i++) {
    if (i > 0) await sleep(REINTENTO_ESPERAS_MS[i])
    const live = socketVivo()
    if (!live) {
      ultimoError = new Error('Connection Closed')
      continue
    }
    try {
      return await live.sendMessage(chatId, contenido, opts)
    } catch (e) {
      ultimoError = e instanceof Error ? e : new Error(String(e))
      if (!ES_ERROR_CONEXION.test(ultimoError.message)) throw ultimoError
    }
  }
  throw ultimoError || new Error('Connection Closed')
}

async function reportTioError(conn, context, error) {
  const message = error instanceof Error ? error.message : String(error || 'Error desconocido')
  // Error de conexión en curso de reintento: solo queda en el log. La cola
  // reintenta el episodio sola; avisar al owner en cada intento es el spam
  // de 🚨 que CID no quiere ver (Zombie ep. 8, 28 nov 2026). Los errores que
  // NO son de conexión sí se avisan (son problemas reales).
  if (ES_ERROR_CONEXION.test(message)) {
    console.error(`[tioanime-notify] ${context}: ${message} (conexión; se reintentará)`)
    return
  }
  const stack = error instanceof Error && error.stack
    ? error.stack.split('\n').slice(0, 4).join('\n')
    : ''
  const text = [
    '🚨 *Error en TioAnime Notify*',
    `📍 *Contexto:* ${context}`,
    `💬 *Mensaje:* ${message}`,
    stack && `\n\`\`\`\n${stack}\n\`\`\``,
  ].filter(Boolean).join('\n')
  try {
    await enviarConReintento(ERROR_OWNER_JID, { text: text.slice(0, 4000) })
  } catch (notifyError) {
    console.error(`[tioanime-notify] No se pudo avisar el error al owner: ${notifyError.message}`)
    console.error(`[tioanime-notify] ${context}: ${message}`)
  }
}

// ─── Persistencia ─────────────────────────────────────────────────────────────

function loadJson(file, fallback = {}) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return value && typeof value === 'object' ? value : fallback
  } catch (err) {
    if (fs.existsSync(file)) {
      console.error(`[tioanime-notify] No se pudo leer ${file}: ${err.message}`)
      // Mover el archivo corrupto a un .bak: sin él, el estado se sembraría
      // como "todo nuevo" y los episodios ya enviados volverían a salir.
      try {
        const backup = `${file}.bak-${Date.now()}`
        fs.renameSync(file, backup)
        console.error(`[tioanime-notify] Archivo corrupto movido a ${backup}`)
      } catch (renameErr) {
        console.error(`[tioanime-notify] No se pudo respaldar ${file}: ${renameErr.message}`)
      }
      void reportTioError(global.tioConn, `Archivo de datos corrupto: ${path.basename(file)}`, err)
    }
    return fallback
  }
}

function saveJsonAtomic(file, data) {
  const tempFile = `${file}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2))
    fs.renameSync(tempFile, file)
  } catch (err) {
    try { fs.unlinkSync(tempFile) } catch (_) {}
    console.error(`[tioanime-notify] No se pudo guardar ${file}: ${err.message}`)
  }
}

function loadSeen()   { return loadJson(SEEN_FILE) }
function saveSeen(d)  { saveJsonAtomic(SEEN_FILE, d) }
function loadState()  { return loadJson(STATE_FILE) }
function saveState(d) { saveJsonAtomic(STATE_FILE, d) }
function getGlobalIntervalSec() {
  const state = loadState()
  const configured = Number(state.__config?.intervalSec)
  return Number.isFinite(configured)
    ? Math.min(Math.max(configured, MIN_INTERVAL_SECONDS), MAX_INTERVAL_SECONDS)
    : CHECK_INTERVAL_SECONDS
}
function setGlobalIntervalSec(intervalSec) {
  const state = loadState()
  state.__config = { ...(state.__config || {}), intervalSec }
  saveState(state)
}

function getRecipientChatIds(extra = []) {
  const state = loadState()
  const configured = Object.keys(state).filter(chatId => chatId !== '__config' && chatId.endsWith('@g.us'))
  return [...new Set([CENTRAL_CHAT_ID, ...configured, ...extra].filter(Boolean))]
}

async function avisarNuevosEpisodiosAlCentral(nuevos, conn) {
  if (!Array.isArray(nuevos) || !nuevos.length) return
  const resumen = nuevos
    .map((ep, index) => `${index + 1}. *${ep.titulo}* — Ep ${zeroPad(ep.epNum)}${ep.fuente === 'latanime' ? ' [LatAnime]' : ' [TioAnime]'}`)
    .join('\n')
  try {
    await enviarConReintento(CENTRAL_CHAT_ID, {
      text: `📋 *${nuevos.length} episodios nuevos detectados*\n\n${resumen}\n\n⏳ _Se descargarán una sola vez desde el grupo central..._`,
    })
  } catch (error) {
    console.error(`[tioanime-notify] No se pudo enviar el aviso al grupo central: ${error.message}`)
    void reportTioError(conn, 'Aviso de episodios nuevos al grupo central', error)
  }
}

function normalizeAnimeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const COVER_NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000

function getCachedCover(key) {
  if (!key || !global.tioAnimeCoverCache.has(key)) return undefined
  const value = global.tioAnimeCoverCache.get(key)
  if (value === null) {
    const negativeAt = global.tioAnimeCoverNegTime.get(key) || 0
    if (Date.now() - negativeAt >= COVER_NEGATIVE_TTL_MS) {
      global.tioAnimeCoverCache.delete(key)
      global.tioAnimeCoverNegTime.delete(key)
      return undefined
    }
  }
  return value
}

const COVER_CACHE_MAX = 300

function setCachedCoverPositive(key, cover) {
  if (!key) return
  // Map conserva el orden de inserción: expulsa los más antiguos para no crecer sin límite.
  while (global.tioAnimeCoverCache.size >= COVER_CACHE_MAX) {
    const oldest = global.tioAnimeCoverCache.keys().next().value
    if (oldest === undefined) break
    global.tioAnimeCoverCache.delete(oldest)
    global.tioAnimeCoverNegTime.delete(oldest)
  }
  global.tioAnimeCoverCache.set(key, cover)
  global.tioAnimeCoverNegTime.delete(key)
}

function setCachedCoverNegative(key) {
  if (!key) return
  global.tioAnimeCoverNegTime.set(key, Date.now())
  global.tioAnimeCoverCache.set(key, null)
}

function buildAniListSearchTitles(titulo, slug, epNum) {
  const candidates = []
  const addCandidate = value => {
    const candidate = String(value || '').replace(/\s+/g, ' ').trim()
    const key = normalizeAnimeTitle(candidate)
    if (candidate && key && !candidates.some(item => normalizeAnimeTitle(item) === key)) candidates.push(candidate)
  }

  addCandidate(titulo)
  let slugText = String(slug || '')
  try { slugText = decodeURIComponent(slugText) } catch (_) {}
  const cleanedSlug = cleanTitle(slugText.replace(/[-_]+/g, ' '), epNum)
  addCandidate(cleanedSlug)

  const words = cleanedSlug.split(/\s+/).filter(Boolean)
  const titleWords = new Set(normalizeAnimeTitle(titulo).split(/\s+/).filter(Boolean))
  for (let size = Math.min(words.length - 1, 8); size >= 2 && candidates.length < 10; size--) {
    const suffix = words.slice(-size)
    const sharedWords = suffix.filter(word => titleWords.has(normalizeAnimeTitle(word))).length
    if (sharedWords * 2 <= suffix.length) addCandidate(suffix.join(' '))
  }
  return candidates
}

function looksSpanish(text) {
  const value = String(text || '').toLowerCase()
  if (/[ñáéíóúü]/.test(value)) return true
  return /\b(?:el|la|los|las|de|del|que|esta|este|esto|muerta|muerto|vida|mundo|amor|guerra|nino|nina|noche|dia|tierra|cielo|muerte|sangre|fuego|agua|corazon|alma|ciudad|pais|rey|reina|espada|magia|heroe|princesa|secreto|viaje|historia)\b/i.test(value)
}

async function translateToEnglish(text) {
  try {
    const response = await axios.get('https://api.mymemory.translated.net/get', {
      params: { q: text, langpair: 'es|en' },
      timeout: 8000,
    })
    const translated = response.data?.responseData?.translatedText
    if (!translated || typeof translated !== 'string') return null
    if (normalizeAnimeTitle(translated) === normalizeAnimeTitle(text)) return null
    return translated
  } catch (_) {
    return null
  }
}

async function queryAniList(searchTerm) {
  const query = `query ($search: String) { Page(perPage: 3) { media(search: $search, type: ANIME) { id title { romaji english native } coverImage { extraLarge large medium } } } }`
  try {
    const response = await axios.post(ANILIST_URL, { query, variables: { search: searchTerm } }, {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      timeout: 10000,
    })
    const results = response.data?.data?.Page?.media || []
    for (const media of results) {
      const cover = media?.coverImage?.extraLarge || media?.coverImage?.large || media?.coverImage?.medium
      if (cover) return cover
    }
  } catch (error) {
    if (error.response?.status !== 404) {
      console.warn(`[tioanime-notify] AniList no pudo resolver "${searchTerm}": ${error.message}`)
    }
  }
  return null
}

const DRIVE_FILE_CACHE_TTL_MS = 30 * 60 * 1000

async function downloadDriveImage(fileId) {
  const response = await fetch(`https://drive.google.com/uc?id=${encodeURIComponent(fileId)}&export=download`, {
    redirect: 'follow',
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} al descargar desde Drive`)
  const contentType = response.headers.get('content-type') || ''
  if (!/^image\//i.test(contentType)) throw new Error(`Drive devolvió ${contentType || 'un contenido no válido'}`)
  return Buffer.from(await response.arrayBuffer())
}

async function getDriveFiles() {
  if (!GOOGLE_DRIVE_PUBLIC_FOLDERS.length) return []
  const now = Date.now()
  if (Array.isArray(global.tioDriveCoverFiles)
    && now - global.tioDriveCoverFilesAt < DRIVE_FILE_CACHE_TTL_MS) {
    return global.tioDriveCoverFiles
  }

  try {
    const listed = (await Promise.all(GOOGLE_DRIVE_PUBLIC_FOLDERS.map(folder => listFiles(folder))))
      .flat()
      .filter(file => file?.id)
    const uniqueFiles = [...new Map(listed.map(file => [file.id, file])).values()]
    const withMetadata = await Promise.all(uniqueFiles.map(async file => {
      if (file.name && /\.(?:jpe?g|png|webp|gif)$/i.test(file.name)) return file
      try {
        const metadata = await getFileMetadata(file.id)
        return { ...file, name: metadata.filename, mimeType: metadata.mimeType }
      } catch (_) {
        return null
      }
    }))
    global.tioDriveCoverFiles = withMetadata.filter(file =>
      file?.id && /^image\//i.test(file.mimeType || '')
      && /\.(?:jpe?g|png|webp|gif)$/i.test(file.name || '')
    )
    global.tioDriveCoverFilesAt = now
    console.log(`[tioanime-notify] Google Drive público: ${global.tioDriveCoverFiles.length} imágenes indexadas en ${GOOGLE_DRIVE_PUBLIC_FOLDERS.length} carpeta(s)`)
    return global.tioDriveCoverFiles
  } catch (error) {
    if (!global.tioDriveCoverWarned) {
      global.tioDriveCoverWarned = true
      console.warn(`[tioanime-notify] Google Drive público no disponible: ${error.message}`)
    }
    return []
  }
}

async function getDriveCover(titulo, slug = '', epNum = 0) {
  if (!GOOGLE_DRIVE_PUBLIC_FOLDERS.length) return null
  const files = await getDriveFiles()
  const searchKeys = buildAniListSearchTitles(cleanTitle(titulo, epNum), slug, epNum)
    .map(normalizeAnimeTitle)
    .filter(Boolean)
  const file = files.find(candidate => {
    const fileName = normalizeAnimeTitle(String(candidate.name || '').replace(/\.[^.]+$/, ''))
    return searchKeys.some(key => fileName.includes(key) || key.includes(fileName))
  })
  if (!file) return null

  try {
    // Descarga binaria directa: evita que better-gdrive convierta bytes de imágenes a texto.
    const buffer = await downloadDriveImage(file.id)
    console.log(`[tioanime-notify] 🖼️ Portada encontrada en Google Drive: ${file.name}`)
    return buffer
  } catch (error) {
    console.warn(`[tioanime-notify] No se pudo descargar la portada de Drive (${file.name}): ${error.message}`)
    return null
  }
}

async function getAniListCover(titulo, slug = '', epNum = 0) {
  const cleaned = cleanTitle(titulo, epNum)
  let decodedSlug = String(slug || '')
  try { decodedSlug = decodeURIComponent(decodedSlug) } catch (_) {}
  const slugText = cleanTitle(decodedSlug
    .replace(/[-_]+/g, ' ')
    .replace(/\b(?:episode|episodio|ep)\s*\d*.*/i, ''), epNum)
  const primaryKey = normalizeAnimeTitle(cleaned)
  const slugKey = normalizeAnimeTitle(slugText)
  const cacheKeys = [...new Set([primaryKey, slugKey].filter(Boolean))]
  if (!cacheKeys.length) return null

  const cachedValues = cacheKeys.map(getCachedCover)
  const cachedPositive = cachedValues.find(value => typeof value === 'string' && value)
  if (cachedPositive) return cachedPositive
  if (cachedValues.length && cachedValues.every(value => value === null)) return null

  try {
    const searchTitles = buildAniListSearchTitles(cleaned, slugText, epNum)
    for (const searchTitle of searchTitles) {
      const cover = await queryAniList(searchTitle)
      if (cover) {
        const positiveKeys = [...new Set([...cacheKeys, normalizeAnimeTitle(searchTitle)].filter(Boolean))]
        for (const key of positiveKeys) setCachedCoverPositive(key, cover)
        return cover
      }
    }

    if (looksSpanish(cleaned) || looksSpanish(slugText)) {
      const translated = await translateToEnglish(cleaned || slugText)
      if (translated && !searchTitles.some(value => normalizeAnimeTitle(value) === normalizeAnimeTitle(translated))) {
        const cover = await queryAniList(translated)
        if (cover) {
          const positiveKeys = [...new Set([...cacheKeys, normalizeAnimeTitle(translated)].filter(Boolean))]
          for (const key of positiveKeys) setCachedCoverPositive(key, cover)
          return cover
        }
      }
    }

    for (const key of cacheKeys) setCachedCoverNegative(key)
    return null
  } catch (error) {
    console.error(`[tioanime-notify] AniList no disponible para "${cleaned || slugText}": ${error.message}`)
    for (const key of cacheKeys) setCachedCoverNegative(key)
    return null
  }
}

async function describeRecipientGroups(conn, currentChatId = null) {
  const groups = getRecipientChatIds()
  const state = loadState()
  const descriptions = await Promise.all(groups.map(async (jid, index) => {
    const cachedName = conn?.chats?.[jid]?.subject || conn?.chats?.[jid]?.metadata?.subject || ''
    let subject = cachedName
    if (!subject && typeof conn?.groupMetadata === 'function') {
      try {
        const metadata = await conn.groupMetadata(jid)
        subject = metadata?.subject || ''
      } catch (_) {}
    }
    const isCentral = jid === CENTRAL_CHAT_ID
    const entry = global.tioActiveChats.get(jid) || state[jid] || null
    const sentCount = Number(entry?.sentCount) || 0
    const metaParts = []
    if (entry?.startedAt) metaParts.push(`activo ${formatDurationDetailed(Date.now() - Number(entry.startedAt))}`)
    metaParts.push(`${sentCount} envío${sentCount === 1 ? '' : 's'}`)
    const marker = currentChatId && jid === currentChatId ? ' ⬅️' : ''
    const title = isCentral
      ? `🎯 *Central${subject ? ` (${subject})` : ''}*`
      : `📣 *${subject || 'Grupo receptor'}*`
    return `${index + 1}. ${title}${marker}\n   └ \`${jid}\` · ${metaParts.join(' · ')}`
  }))
  return descriptions
}

function absoluteUrl(value, base) {
  try { return new URL(value, base).href } catch (_) { return '' }
}

function parseEpisodeHref(href, baseUrl) {
  const epUrl = absoluteUrl(href, baseUrl)
  if (!epUrl) return null
  let pathname
  try { pathname = decodeURIComponent(new URL(epUrl).pathname) } catch (_) { return null }
  const match = pathname.match(/\/ver\/([^/]+?)(?:[-_](?:episode|episodio|ep)[-_]?)?(?:[-_])?(\d+)(?:[-_](?:sub|latino|castellano|espanol|español|esp|dub|hd|fhd|1080p|720p|480p))?\/?$/i)
    || pathname.match(/\/ver\/([^/]+?)[-_](\d+)\/?$/i)
  if (!match) return null
  const epNum = Number.parseInt(match[2], 10)
  if (!Number.isInteger(epNum) || epNum < 0) return null
  const slug = match[1].replace(/[-_](?:episode|episodio|ep)$/i, '')
  const normSlug = slug
    .replace(/[-_](?:sub|latino|castellano|espanol|español|esp|dub|hd|fhd|1080p|720p|480p)$/i, '')
    .toLowerCase()
  return { slug, normSlug, epNum, epUrl }
}

async function getPage(url, options = {}, attempts = 3) {
  const cached = httpCache.get(url) || {}
  const headers = { ...(options.headers || {}) }
  if (cached.etag) headers['If-None-Match'] = cached.etag
  if (cached.lastModified) headers['If-Modified-Since'] = cached.lastModified

  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await axios.get(url, {
        ...options,
        headers,
        timeout: options.timeout || 8000,
        validateStatus: status => status === 304 || (status >= 200 && status < 300),
      })
      if (response.status === 304) throw new NotModified(url)

      const etag = response.headers.etag
      const lastModified = response.headers['last-modified']
      if (etag || lastModified) httpCache.set(url, { etag, lastModified })
      else httpCache.delete(url)
      return response
    } catch (err) {
      if (err instanceof NotModified) throw err
      lastError = err
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, attempt * 1000))
    }
  }
  throw lastError
}

function detectarServidor(url, label = '') {
  const u = `${url} ${label}`.toLowerCase()
  if (isKnownVoeMirrorUrl(url)) return 'voe'
  if (u.includes('mega.nz') || u.includes('mega.co.nz')) return 'mega'
  if (/\bmega\b/.test(u) && !u.includes('megacloud')) return 'mega'
  if (u.includes('mediafire')) return 'mediafire'
  if (u.includes('voe')) return 'voe'
  if (u.includes('yourupload')) return 'yourupload'
  if (u.includes('savefiles')) return 'savefiles'
  if (u.includes('hexload')) return 'hexload'
  if (u.includes('dsvplay')) return 'dsvplay'
  if (u.includes('byse')) return 'byse'
  if (u.includes('cloud')) return 'cloud'
  return ''
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function zeroPad(n)  { return String(n).padStart(2, '0') }
function formatInterval(seconds) {
  const value = Number(seconds)
  if (Number.isInteger(value) && value % 60 === 0) return `${value / 60} min`
  return `${value} segundos`
}
function parseIntervalInput(value) {
  const raw = String(value || '').trim().toLowerCase().replace(',', '.')
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*(s|seg|segs|segundo|segundos|m|min|mins|minuto|minutos)?$/i)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  const seconds = /^m/i.test(match[2] || '') ? amount * 60 : amount
  return Number.isInteger(seconds) ? seconds : Math.round(seconds)
}
function formatActiveTime(startedAt) {
  const totalMinutes = Math.max(0, Math.floor((Date.now() - Number(startedAt || Date.now())) / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}
function formatDurationDetailed(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const days = Math.floor(totalSec / 86_400)
  const hours = Math.floor((totalSec % 86_400) / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  if (days > 0) return `${days}d ${hours}h ${minutes}m`
  if (hours > 0) return `${hours}h ${minutes}m`
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}
function formatClockLima(timestamp) {
  if (!timestamp) return '--:--:--'
  try {
    return new Date(timestamp).toLocaleTimeString('es-PE', {
      timeZone: 'America/Lima',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch (_) {
    return new Date(timestamp).toISOString().slice(11, 19)
  }
}
function formatSourceStatusLine(label, info) {
  const state = info || { status: 'pendiente', count: 0, at: 0, error: null }
  if (state.status === 'ok') {
    return `${label}: ✅ OK (${state.count} eps · ${formatClockLima(state.at)})`
  }
  if (state.status === '304') {
    const countText = state.count ? `${state.count} eps · ` : ''
    return `${label}: ⚡ Sin cambios 304 (${countText}${formatClockLima(state.at)})`
  }
  if (state.status === 'error') {
    const reason = String(state.error || 'fallo').slice(0, 60)
    return `${label}: ❌ Error (${reason} · ${formatClockLima(state.at)})`
  }
  return `${label}: ⏳ Pendiente`
}
function countActiveFailedEpisodes() {
  const now = Date.now()
  let active = 0
  for (const [id, at] of global.tioFailedEpisodes.entries()) {
    if (now - at > FALLO_RETRY_TTL_MS) {
      global.tioFailedEpisodes.delete(id)
    } else {
      active++
    }
  }
  return active
}
function safeFile(s) { return s.replace(/[\\/\\*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() }
const ROMAN_SEASONS = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10 }
function seasonValue(value) {
  const token = String(value || '').toUpperCase()
  return /^\d+$/.test(token) ? Number(token) : ROMAN_SEASONS[token] || 1
}
function getSeasonNumber(...values) {
  const text = values.filter(Boolean).join(' ')
  if (/\bAct\s+(?:VIII|VII|VI|IX|IV|V|III|II|X|I)\b/i.test(text)
    && !/(?:temporada|season|saison|\bS\s*\d+\b|\bT\s*\d+\b)/i.test(text)) return 1
  const token = '(\\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)'
  const patterns = [
    /\b(first|second|third|fourth|fifth)\s+season\b/i,
    new RegExp(`${token}\\s*(?:st|nd|rd|th|ª|º)?\\s*(?:temporada|season|saison)`, 'i'),
    new RegExp(`(?:temporada|season|saison)\\s*[-_: ]?\\s*${token}`, 'i'),
    new RegExp(`\\b(?:S|T)\\s*${token}\\b`, 'i'),
    /\b(?:VIII|VII|VI|IX|IV|V|III|II|X)\b/i,
  ]
  let match
  for (const pattern of patterns) {
    match = text.match(pattern)
    if (match) break
  }
  const wordSeasons = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5 }
  const season = match?.[1]
    ? (wordSeasons[match[1].toLowerCase()] || seasonValue(match[1]))
    : wordSeasons[match?.[0]?.split(/\s+/)[0]?.toLowerCase()] || 1
  return season > 1 ? season : 1
}
function cleanTitle(titulo, epNum) {
  return titulo
    .replace(new RegExp(`^\\s*(?:episodio|cap[ií]tulo|capitulo)\\s*0?${Number(epNum)}\\s*[-–—:]?\\s*`, 'i'), '')
    .replace(new RegExp(`\\s*[-–—:]?\\s*${Number(epNum)}\\s*$`), '')
    .replace(/\s*(?:first|second|third|fourth|fifth)\s+season/ig, '')
    .replace(/\s*(?:(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)(?:st|nd|rd|th|ª|º)?\s*)?(?:temporada|season|saison)\s*[-_: ]*\s*(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)?/ig, '')
    .replace(/\s*\b(?:S|T)\s*(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)\b/ig, '')
    .replace(/(^|[\s()[\]{}\-_:])(?:VIII|VII|VI|IX|IV|V|III|II|X)(?=$|[\s()[\]{}\-_:])/ig, (match, prefix, offset, full) => {
      // "Act II" es parte del título de Diamond no Ace, no una marca de temporada.
      return /\bAct\s*$/i.test(full.slice(0, offset)) ? match : prefix
    })
    .replace(/\s*(?:sub\s+)?español(?:\s+(?:latino|castellano|de\s+españa))?\s*(?:🇲🇽|🇪🇸)?/ig, '')
    .replace(/\s*(?:latino|castellano)\s*(?:🇲🇽|🇪🇸)?/ig, '')
    .replace(/\s*\(\s*(?:720p|1080p)\s*\)/ig, '')
    .replace(/\s+/g, ' ')
    .trim()
}
function buildFileName(titulo, epNum, fuente = 'tioanime', idioma = 'latino', slug = '') {
  const season = getSeasonNumber(titulo, slug)
  const seasonLabel = season > 1 ? `T${season} ` : ''
  const title = cleanTitle(titulo, epNum)
  const details = fuente === 'latanime'
    ? `Español ${idioma === 'castellano' ? 'Castellano 🇪🇸' : 'Latino 🇲🇽'} (1080p)`
    : 'Sub Español (720p)'
  return `${zeroPad(epNum)} ${seasonLabel}${safeFile(title)} ${details} [[𝗖𝗜𝗗]].mp4`
}

function build360FileName(fileName) {
  return fileName.replace(/\(\d{3,4}p\)/i, '(360p)')
}

function fmtBytes(b) {
  if (!b || b <= 0) return '0 KB'
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB'
  if (b >= 1048576)    return (b / 1048576).toFixed(2) + ' MB'
  return (b / 1024).toFixed(2) + ' KB'
}



// ─── Scraping ─────────────────────────────────────────────────────────────────

async function fetchLatestEpisodes() {
  const { data } = await getPage(TIOANIME_URL, { headers: HEADERS })
  const $    = cheerio.load(data)
  const lista = []

  $('ul.episodes-list li, .episodes-list li, article.episode, .episode-item, .anime-item, [class*="episode"], [class*="item"]').each((_, el) => {
    const $el   = $(el)
    const aTag  = $el.find('a').first()
    const href  = aTag.attr('href') || ''
    if (!href) return

    const parsed = parseEpisodeHref(href, TIOANIME_URL)
    if (!parsed) return
    const { slug, normSlug, epNum, epUrl } = parsed
    const titulo = ($el.find('h3, h2, .title, .anime-title, p').first().text() || aTag.attr('title') || slug.replace(/-/g, ' ')).trim()
    const imgEl  = $el.find('img').first()
    const imgSrc = imgEl.attr('src') || imgEl.attr('data-src') || imgEl.attr('data-lazy-src') || ''
    const imgUrl = !imgSrc ? '' : imgSrc.startsWith('//') ? 'https:' + imgSrc : absoluteUrl(imgSrc, TIOANIME_URL)
    const id       = `${normSlug}-${epNum}`

    if (!lista.find(e => e.id === id)) lista.push({ id, slug: normSlug, titulo, epNum, epUrl, imgUrl })
  })

  if (lista.length === 0) {
    $('a[href*="/ver/"]').each((_, el) => {
      const href = $(el).attr('href') || ''
      const parsed = parseEpisodeHref(href, TIOANIME_URL)
      if (!parsed) return
      const { slug, normSlug, epNum, epUrl } = parsed
      const titulo = ($(el).attr('title') || $(el).text() || slug.replace(/-/g, ' ')).trim()
      const id       = `${normSlug}-${epNum}`
      if (!lista.find(e => e.id === id)) lista.push({ id, slug: normSlug, titulo, epNum, epUrl, imgUrl: '' })
    })
  }

  console.log(`[tioanime-notify] ${lista.length} episodios en portada`)
  return lista
}

async function scrapeServidores(epUrl) {
  const { data } = await axios.get(epUrl, { headers: { ...HEADERS, Referer: TIOANIME_URL }, timeout: 15000 })
  const $    = cheerio.load(data)
  const srvs = []

  // 1) Extraer primero de la propia página HTML (`a[href]` + `var videos`):
  // TioAnime incrusta todos los servidores ahí y `/api/download` ya no existe
  // (devolvía 404 en cada episodio).
  $('a[href]').each((_, el) => {
    const href  = $(el).attr('href') || ''
    if (!href.startsWith('http')) return
    const servidor    = detectarServidor(href, $(el).text())
    const esTio       = TIO_SERVIDORES.includes(servidor)
    const sinSoporte  = href.includes('hqq.tv') || href.includes('netu.tv') || href.includes('netu.ac')
    if (sinSoporte || !esTio) return
    if (!srvs.find(s => s.url === href)) {
      const label = $(el).text().trim().toLowerCase()
      srvs.push({ nombre: servidor || label || 'descarga', url: href, directo: servidor === 'mega' })
    }
  })

  $('script').each((_, el) => {
    const code = $(el).html() || ''
    if (!code.includes('var videos')) return
    const match = code.match(/var\s+videos\s*=\s*(\[\s*\[[\s\S]*?\]\s*\])\s*[;,]?/)
    if (match) {
      try {
        for (const item of JSON.parse(match[1])) {
          if (!Array.isArray(item) || !item[1]?.startsWith('http')) continue
          const url    = item[1]
          const nombre = String(item[0]).toLowerCase()
          if (srvs.find(s => s.url === url)) continue
          const servidor = detectarServidor(url, nombre)
          const sinSoporte  = url.includes('hqq.tv') || url.includes('netu.tv') || url.includes('netu.ac')
          if (sinSoporte || !TIO_SERVIDORES.includes(servidor)) continue
          srvs.push({ nombre: servidor, url, directo: servidor === 'mega' })
        }
      } catch (_) {}
    }
    const mArr = code.match(/var\s+videos\s*=\s*(\[[\s\S]*?\]);/)
    if (mArr && !srvs.find(s => !s.directo)) {
      try {
        for (const item of JSON.parse(mArr[1])) {
          const url = item?.url || item?.file || item?.code || ''
          const nom = (item?.title || item?.label || item?.server || '').toLowerCase()
          if (!url.startsWith('http') || srvs.find(s => s.url === url)) continue
          const servidor   = detectarServidor(url, nom)
          const sinSoporte = url.includes('hqq.tv') || url.includes('netu.tv') || url.includes('netu.ac')
          if (sinSoporte || !TIO_SERVIDORES.includes(servidor)) continue
          srvs.push({ nombre: servidor, url, directo: servidor === 'mega' })
        }
      } catch (_) {}
    }
  })

  // 2) Respaldo silencioso a `/api/download` únicamente si el HTML no trajo ningún servidor compatible.
  if (srvs.length === 0) {
    const slugMatch = epUrl.match(/\/ver\/(.+)$/)
    const epSlug    = slugMatch?.[1]?.replace(/\/$/, '') || ''
    if (epSlug) {
      try {
        const apiUrl = `${TIOANIME_URL}/api/download?episode=${encodeURIComponent(epSlug)}`
        const apiRes = await axios.get(apiUrl, {
          headers: { ...HEADERS, Referer: epUrl, 'X-Requested-With': 'XMLHttpRequest' },
          timeout: 8000,
        })
        const descargas = Array.isArray(apiRes.data) ? apiRes.data : (apiRes.data?.downloads || apiRes.data?.data || [])
        for (const d of descargas) {
          const url    = d.url || d.link || d.href || ''
          const nombre = (d.server || d.name || d.label || '').toLowerCase()
          if (!url.startsWith('http') || srvs.find(s => s.url === url)) continue
          const sinSoporte = url.includes('hqq.tv') || url.includes('netu.tv') || url.includes('netu.ac')
          if (sinSoporte) continue
          const servidor = detectarServidor(url, nombre)
          if (!servidor || !TIO_SERVIDORES.includes(servidor)) continue
          srvs.push({ nombre: servidor, url, directo: servidor === 'mega' })
        }
      } catch (_) {
        // `/api/download` está retirado en tioanime.com (404): ignorar en silencio.
      }
    }
  }

  if (srvs.length === 0) {
    $('iframe[src]').each((_, el) => {
      const src = $(el).attr('src') || ''
      if (src.startsWith('http')) srvs.push({ nombre: 'iframe', url: src, directo: false })
    })
  }
  return srvs
}

async function fetchLatestEpisodesLatAnime() {
  const { data } = await getPage(LATANIME_URL, { headers: HEADERS })
  const $    = cheerio.load(data)
  const lista = []

  $('a[href*="/ver/"]').each((_, el) => {
    const href  = $(el).attr('href') || ''
    const parsed = parseEpisodeHref(href, LATANIME_URL)
    if (!parsed) return
    const { slug, normSlug, epNum, epUrl } = parsed
    const tAttr  = ($(el).attr('title') || '').trim()
    const tFind  = $(el).find('h1, h2, h3, [class*="title"], [class*="name"]').first().text().trim()
    const tSlug  = slug.replace(/-episodio$/i, '').replace(/-/g, ' ').trim()
    const titulo = tAttr || tFind || tSlug
    const imgEl  = $(el).find('img').first()
    const imgSrc = imgEl.attr('data-src') || imgEl.attr('data-lazy') || imgEl.attr('data-original') || imgEl.attr('data-lazy-src') || imgEl.attr('src') || ''
    const imgUrl = (!imgSrc || imgSrc.startsWith('data:')) ? '' : imgSrc.startsWith('//') ? 'https:' + imgSrc : absoluteUrl(imgSrc, LATANIME_URL)
    const idiomaTexto = [
      href,
      $(el).attr('title'),
      $(el).attr('aria-label'),
      $(el).attr('data-language'),
      $(el).attr('data-lang'),
      tFind,
      $(el).text(),
      $(el).find('img').first().attr('alt'),
    ].filter(Boolean).join(' ').toLowerCase()
    const idiomaNormalizado = idiomaTexto.normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
    const esCastellano = idiomaTexto.includes('🇪🇸')
      || /\bcastellano\b|\bespanol(?:\s+(?:de\s+)?espana)\b|\bes\s+es\b/i.test(idiomaNormalizado)
    const idioma = esCastellano ? 'castellano' : 'latino'
    const id = `lat-${normSlug}-${epNum}-${idioma}`
    if (!lista.find(e => e.id === id)) lista.push({ id, slug, titulo, epNum, epUrl, imgUrl, fuente: 'latanime', idioma })
  })
  return lista
}

async function scrapeServidoresLatAnime(epUrl) {
  const { data } = await axios.get(epUrl, { headers: { ...HEADERS, Referer: LATANIME_URL }, timeout: 15000 })
  const $    = cheerio.load(data)
  const srvs = []

  $('a[href]').each((_, el) => {
    const href  = $(el).attr('href') || ''
    const label = $(el).text().trim().toLowerCase()
    if (!href.startsWith('http')) return

    const servidor = detectarServidor(href, label)
    const esLat = LAT_SERVIDORES.includes(servidor)
    const esRedirector = !href.includes('latanime.org') && !href.includes('javascript') && !href.includes('#') && href.length > 20 && !href.match(/\.(jpg|png|gif|css|js)$/)

    if (srvs.find(s => s.url === href)) return
    if (esLat) srvs.push({ nombre: servidor, url: href, directo: servidor === 'mega' || servidor === 'mediafire' })
    else if (esRedirector) srvs.push({ nombre: label || 'redir', url: href, directo: false, esRedirector: true })
  })

  // Solo vale la pena seguir un redirector si puede terminar en un servidor conocido.
  // Redes sociales y enlaces varios del HTML nunca lo harán: se descartan sin pedirlos.
  const REDIRECTOR_JUNK_RE = /^(?:www\.|m\.|mobile\.|web\.)?(?:facebook|fb\.watch|instagram|twitter|x|tiktok|youtube|youtu\.be|discord(?:app)?|t\.me|telegram\.me|wa\.me|api\.whatsapp|whatsapp|linktr\.ee|linktree|pinterest|reddit|vk|medium\.com|patreon)(?:\.|\/|$)/i
  const MAX_REDIRECTORES = 6
  const hostDe = url => { try { return new URL(url).hostname } catch (_) { return '' } }
  for (let index = srvs.length - 1; index >= 0; index -= 1) {
    const item = srvs[index]
    if (!item.esRedirector) continue
    const host = hostDe(item.url)
    if (!host || REDIRECTOR_JUNK_RE.test(host)) srvs.splice(index, 1)
  }

  const redirs = srvs.filter(s => s.esRedirector).slice(0, MAX_REDIRECTORES)
  // Los redirectores que excedan el tope se retiran: sin resolver quedarían como basura.
  for (const extra of srvs.filter(s => s.esRedirector).slice(MAX_REDIRECTORES)) {
    const index = srvs.indexOf(extra)
    if (index !== -1) srvs.splice(index, 1)
  }
  for (const r of redirs) {
    try {
      const res = await axios.get(r.url, { headers: { 'User-Agent': UA, 'Referer': LATANIME_URL }, maxRedirects: 5, timeout: 10000, validateStatus: () => true })
      const body     = typeof res.data === 'string' ? res.data : ''
      const finalUrl = res.request?.res?.responseUrl || ''
      const dominios = ['mega.nz','mediafire.com','voe.sx','yourupload.com','savefiles','hexload','dsvplay','byse']
      let urlReal = null
      for (const d of dominios) {
        const match = body.match(new RegExp(`https?://[^"'\\s]*${d.replace('.','\\.')}[^"'\\s]*`))
        if (match) { urlReal = match[0]; break }
      }
      if (!urlReal) {
        const mirrorsVoe = body.match(/https?:\/\/[^"'\s<>]+/g) || []
        urlReal = mirrorsVoe.find(url => isKnownVoeMirrorUrl(url)) || null
      }
      if (!urlReal && finalUrl && (dominios.some(d => finalUrl.includes(d)) || isKnownVoeMirrorUrl(finalUrl))) urlReal = finalUrl
      if (urlReal) {
        const idx = srvs.findIndex(s => s.url === r.url)
        if (idx !== -1) {
          srvs[idx].url      = urlReal
          srvs[idx].nombre   = detectarServidor(urlReal) || detectarServNombre(urlReal)
          srvs[idx].directo  = ['mega', 'mediafire'].includes(srvs[idx].nombre)
          delete srvs[idx].esRedirector
        }
      } else {
        const idx = srvs.findIndex(s => s.url === r.url)
        if (idx !== -1) srvs.splice(idx, 1)
      }
    } catch (err) {
      console.error(`[tioanime-notify] Redirector LatAnime — ${r.url}: ${err.message}`)
      const idx = srvs.findIndex(s => s.url === r.url)
      if (idx !== -1) srvs.splice(idx, 1)
    }
  }

  $('[data-src], [data-player], [data-url], iframe[src]').each((_, el) => {
    const raw = $(el).attr('data-src') || $(el).attr('data-player') || $(el).attr('data-url') || $(el).attr('src') || ''
    let embedUrl = raw
    try {
      const decoded = Buffer.from(raw, 'base64').toString('utf-8')
      if (decoded.startsWith('http')) embedUrl = decoded
    } catch (err) {
      console.error(`[tioanime-notify] Embed LatAnime — ${epUrl}: ${err.message}`)
    }
    const servidor = detectarServidor(embedUrl)
    if (embedUrl.startsWith('http') && servidor && LAT_SERVIDORES.includes(servidor) && !srvs.find(s => s.url === embedUrl)) {
      srvs.push({ nombre: servidor, url: embedUrl, directo: servidor === 'mega' || servidor === 'mediafire' })
    }
  })
  return srvs
}

function detectarServNombre(url) {
  return detectarServidor(url) || 'embed'
}

// ─── Descarga ─────────────────────────────────────────────────────────────────

const PREFS_TIO = [...TIO_SERVIDORES]
const PREFS_LAT = [...LAT_SERVIDORES]

function ordenarServidores(srvs, fuente = 'tioanime') {
  const preferencias = fuente === 'latanime' ? PREFS_LAT : PREFS_TIO
  const permitidos = new Set(preferencias)
  const vistos = new Set()
  return [...srvs].filter(srv => permitidos.has(srv.nombre)).sort((a, b) => {
    const ia = preferencias.indexOf(a.nombre)
    const ib = preferencias.indexOf(b.nombre)
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
  }).filter(srv => {
    if (vistos.has(srv.nombre)) return false
    vistos.add(srv.nombre)
    return true
  })
}

async function descargarMega(megaUrl, outputDir, fileName) {
  if (!megaUrl || typeof megaUrl !== 'string') throw new Error('Mega: URL vacía')

  const normalizarMegaUrl = (value) => {
    const raw = value.trim()
    if (!/^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz)\//i.test(raw)) {
      throw new Error('Mega: dominio o URL no válidos')
    }
    if (/\/folder\//i.test(raw) || /#F!/i.test(raw)) {
      throw new Error('Mega: los enlaces de carpetas no están soportados')
    }

    const match = raw.match(/\/\/(?:www\.)?mega\.(?:nz|co\.nz)\/(?:file|embed)\/!?([A-Za-z0-9_-]{8,})[#!]([A-Za-z0-9_-]{20,})/i) ||
      raw.match(/#!?([A-Za-z0-9_-]{8,})!([A-Za-z0-9_-]{20,})/i)
    if (!match) throw new Error('Mega: enlace sin ID o clave de archivo')
    return `https://mega.nz/file/${match[1]}#${match[2]}`
  }

  const url      = normalizarMegaUrl(megaUrl)
  const destPath = path.join(outputDir, fileName)
  const partPath = `${destPath}.part`
  const maxIntentos = 2
  let ultimoError

  for (let intento = 1; intento <= maxIntentos; intento++) {
    try {
      try { fs.rmSync(partPath, { force: true }) } catch (_) {}

      const file = MegaFile.fromURL(url)
      await file.loadAttributes()
      const total = Number(file.size || 0)
      const fileStream = file.download({
        maxConnections: MEGA_MAX_CONNECTIONS,
        initialChunkSize: MEGA_CHUNK_SIZE,
        chunkSizeIncrement: 0,
        maxChunkSize: MEGA_CHUNK_SIZE,
        forceHttps: true,
      })
      let done = 0
      const start = Date.now()
      let lastLog = 0
      const tracker = new Transform({
        transform(chunk, _enc, cb) {
          done += chunk.length
          const secs  = (Date.now() - start) / 1000 || 0.001
          const speed = done / secs
          const now   = Date.now()
          if (now - lastLog > 1000) {
            lastLog = now
            const pct = total > 0 ? (done / total) * 100 : 0
            process.stdout.write(`\r[MEGA] 📥 ${pct.toFixed(1)}% | ${fmtBytes(done)}${total ? ' / ' + fmtBytes(total) : ''} | ${fmtBytes(speed)}/s | intento ${intento}/${maxIntentos}   `)
          }
          cb(null, chunk)
        },
      })

      await pipeline(fileStream, tracker, fs.createWriteStream(partPath))
      const downloadedSize = fs.statSync(partPath).size
      if (total > 0 && downloadedSize !== total) {
        throw new Error(`Mega: tamaño incompleto (${downloadedSize} de ${total} bytes)`)
      }
      fs.renameSync(partPath, destPath)
      process.stdout.write('\n')
      return destPath
    } catch (err) {
      ultimoError = err
      process.stdout.write('\n')
      try { fs.rmSync(partPath, { force: true }) } catch (_) {}
      if (intento < maxIntentos) {
        console.log(`[tioanime-notify] ⚠️ Mega falló; reintentando (${intento}/${maxIntentos}): ${err.message}`)
        await new Promise(resolve => setTimeout(resolve, 3000))
      }
    }
  }

  throw new Error(`Mega error: ${ultimoError?.message || 'descarga fallida'}`)
}

async function descargarMediaFire(mfUrl, outputDir, fileName) {
  const cleanMediaFireLink = value => String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/^(["'])(.*)\1$/, '$2')
    .trim()
  const asAbsoluteMediaFireLink = value => {
    const clean = cleanMediaFireLink(value)
    if (!clean) return ''
    try { return new URL(clean, mfUrl).href } catch (_) { return '' }
  }
  const quickKey = String(mfUrl).match(/mediafire\.com\/(?:file|file_premium)\/([A-Za-z0-9]+)/i)?.[1]
  let mfLink = ''
  let pageUrl = mfUrl

  // La API puede devolver un enlace CDN sin cargar la página protegida.
  if (quickKey) {
    try {
      const api = await axios.get('https://www.mediafire.com/api/1.5/file/get_links.php', {
        params: { quick_key: quickKey, response_format: 'json', link_type: 'direct_download' },
        headers: { ...HEADERS, Accept: 'application/json' },
        httpsAgent,
        timeout: 12000,
        validateStatus: status => status >= 200 && status < 400,
      })
      mfLink = asAbsoluteMediaFireLink(api.data?.response?.links?.[0]?.direct_download)
    } catch (_) {}

    if (!mfLink) {
      try {
        const api = await axios.get('https://www.mediafire.com/api/1.5/file/get_links.php', {
          params: { quick_key: quickKey, response_format: 'json', link_type: 'normal_download' },
          headers: { ...HEADERS, Accept: 'application/json' },
          httpsAgent,
          timeout: 12000,
          validateStatus: status => status >= 200 && status < 400,
        })
        pageUrl = asAbsoluteMediaFireLink(api.data?.response?.links?.[0]?.normal_download) || pageUrl
      } catch (_) {}
    }
  }

  if (!mfLink) {
    let mfPage
    try {
      const res = await axios.get(pageUrl, {
        headers: { ...HEADERS, Referer: LATANIME_URL },
        httpsAgent,
        timeout: 12000,
        maxRedirects: 5,
        validateStatus: () => true,
      })
      mfPage = typeof res.data === 'string' ? res.data : ''
      if (res.status === 403 && /cloudflare|just a moment|enable javascript/i.test(mfPage)) {
        throw new Error('MediaFire está bloqueado por Cloudflare (403); no entregó el enlace directo')
      }
      const scrambled = mfPage.match(/data-scrambled-url=["']([^"']+)["']/i)?.[1]
      let decodedScrambled = ''
      if (scrambled) {
        try { decodedScrambled = Buffer.from(scrambled, 'base64').toString('utf8') } catch (_) {}
      }
      mfLink = asAbsoluteMediaFireLink(decodedScrambled) ||
               asAbsoluteMediaFireLink(mfPage.match(/href=["'](https?:\/\/download\d+\.mediafire\.com[^"']+)["']/i)?.[1]) ||
               asAbsoluteMediaFireLink(mfPage.match(/id="downloadButton"[^>]+href=["']([^"']+)["']/i)?.[1]) ||
               asAbsoluteMediaFireLink(mfPage.match(/"(https?:\/\/download\d*\.mediafire\.com\/[^"']+)"/i)?.[1])
    } catch (err) { throw new Error(`MediaFire: ${err.message}`) }
  }

  if (!mfLink) throw new Error('MediaFire: sin link directo')

  const destPath = path.join(outputDir, fileName)

  // [MEJORA VELOCIDAD] Averiguar tamaño y soporte de rangos con un HEAD
  let total = 0
  let soportaRangos = false
  try {
    const head = await axios.head(mfLink, { headers: HEADERS, httpsAgent, timeout: 10000 })
    total = parseInt(head.headers['content-length'] || '0')
    soportaRangos = /bytes/i.test(head.headers['accept-ranges'] || '')
  } catch (_) {}

  let done = 0
  let start = Date.now()
  let lastLog = 0
  const reportar = (bytes) => {
    done += bytes
    const now = Date.now()
    if (now - lastLog > 1000) {
      lastLog = now
      const secs  = (now - start) / 1000 || 0.001
      const speed = done / secs
      const pct   = total > 0 ? (done / total) * 100 : 0
      process.stdout.write(`\r[MEDIAFIRE] 📥 ${pct.toFixed(1)}% | ${fmtBytes(done)}${total ? ' / ' + fmtBytes(total) : ''} | ${fmtBytes(speed)}/s   `)
    }
  }

  // ── Descarga paralela por rangos (si el servidor lo permite) ────────────────
  if (soportaRangos && total >= MF_MIN_SIZE_PARALELO) {
    const hilos     = MF_HILOS
    const chunkSize = Math.ceil(total / hilos)
    const partes    = []
    for (let i = 0; i < hilos; i++) {
      const bStart = i * chunkSize
      const bEnd   = Math.min(bStart + chunkSize - 1, total - 1)
      if (bStart > bEnd) break
      partes.push({ start: bStart, end: bEnd, path: `${destPath}.part${i}` })
    }

    try {
      await Promise.all(partes.map(async p => {
        const res = await axios.get(mfLink, {
          responseType: 'stream',
          headers : { ...HEADERS, Referer: 'https://www.mediafire.com/', Range: `bytes=${p.start}-${p.end}` },
          httpsAgent,
          timeout : DL_TIMEOUT,
        })
        if (res.status !== 206) throw new Error(`MediaFire ignoró el rango solicitado (HTTP ${res.status})`)
        const contentRange = res.headers['content-range'] || ''
        if (!contentRange.startsWith(`bytes ${p.start}-${p.end}/`)) {
          throw new Error(`MediaFire devolvió un rango inesperado: ${contentRange || 'sin Content-Range'}`)
        }
        const tracker = new Transform({
          transform(chunk, _enc, cb) {
            reportar(chunk.length)
            cb(null, chunk)
          },
        })
        await pipeline(res.data, tracker, fs.createWriteStream(p.path))
      }))

      // Unir las partes en orden
      const out = fs.createWriteStream(destPath)
      for (const p of partes) {
        const expected = p.end - p.start + 1
        if (fs.statSync(p.path).size !== expected) throw new Error(`Parte incompleta: ${path.basename(p.path)}`)
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(p.path)
          rs.pipe(out, { end: false })
          rs.on('end', resolve)
          rs.on('error', reject)
        })
      }
      await new Promise(resolve => out.end(resolve))
      for (const p of partes) { try { fs.unlinkSync(p.path) } catch (_) {} }

      process.stdout.write('\n')
      console.log(`[tioanime-notify] ⚡ MediaFire descargado en ${partes.length} hilos paralelos`)
      return destPath
    } catch (err) {
      process.stdout.write('\n')
      for (const p of partes) { try { fs.unlinkSync(p.path) } catch (_) {} }
      console.log(`[tioanime-notify] ⚠️ Descarga paralela falló (${err.message}), reintentando en modo simple...`)
      done = 0 // reiniciar contador para el fallback
      start = Date.now()
      lastLog = 0
      // sigue abajo al modo de un solo stream
    }
  }

  // ── Descarga simple (fallback o cuando no hay soporte de rangos) ────────────
  let mfRes
  try {
    mfRes = await axios.get(mfLink, { responseType: 'stream', headers: { ...HEADERS, Referer: 'https://www.mediafire.com/' }, httpsAgent, timeout: DL_TIMEOUT })
  } catch (err) { throw new Error(`MediaFire: ${err.message}`) }

  if (!total) total = parseInt(mfRes.headers['content-length'] || '0')

  const tracker = new Transform({
    transform(chunk, _enc, cb) {
      reportar(chunk.length)
      cb(null, chunk)
    },
  })

  try {
    await pipeline(mfRes.data, tracker, fs.createWriteStream(destPath))
    process.stdout.write('\n')
  } catch (err) {
    process.stdout.write('\n')
    throw new Error(`MediaFire: ${err.message}`)
  }
  return destPath
}

async function descargarUrlServidor(directUrl, serverUrl, outputDir, fileName, servidor) {
  if (!directUrl) throw new Error(`${servidor}: no se encontró un enlace de vídeo`)
  const destPath = path.join(outputDir, fileName)
  const res = await axios.get(directUrl, {
    responseType: 'stream',
    headers: { ...HEADERS, Referer: serverUrl },
    httpsAgent,
    timeout: DL_TIMEOUT,
    maxRedirects: 8,
    validateStatus: status => status >= 200 && status < 400,
  })
  const contentType = String(res.headers['content-type'] || '').toLowerCase()
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    throw new Error(`${servidor}: el enlace no devolvió un vídeo`)
  }
  await pipeline(res.data, fs.createWriteStream(destPath))
  const size = fs.statSync(destPath).size
  if (!size) {
    try { fs.rmSync(destPath, { force: true }) } catch (_) {}
    throw new Error(`${servidor}: archivo vacío`)
  }
  return destPath
}

async function extraerUrlServidor(serverUrl, servidor, patrones) {
  const page = await axios.get(serverUrl, {
    headers: { ...HEADERS, Referer: servidor === 'voe' ? 'https://voe.sx/' : serverUrl },
    timeout: 15000,
    maxRedirects: 8,
    responseType: 'text',
  })
  const html = String(page.data || '').replace(/\\u0026/g, '&').replace(/\\\//g, '/')
  for (const patron of patrones) {
    const match = html.match(patron)
    if (match?.[1]?.startsWith('http')) return match[1].replace(/&amp;/g, '&')
  }
  throw new Error(`${servidor}: no se encontró un enlace MP4 directo`)
}

async function descargarYourUpload(serverUrl, outputDir, fileName) {
  const directUrl = await extraerUrlServidor(serverUrl, 'yourupload', [
    /file["']?\s*:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i,
    /sources?\s*:\s*\[\s*\{[^}]*src\s*:\s*["'](https?:\/\/[^"']+)["']/i,
    /video\[[^\]]+\]\s*=\s*["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i,
    /(https?:\/\/[^"'\s<>]+\.mp4(?:\?[^"'\s<>]*)?)/i,
  ])
  return descargarUrlServidor(directUrl, serverUrl, outputDir, fileName, 'YourUpload')
}

async function descargarVoeTio(voe, outputDir, fileName) {
  const { outputPath: downloadedPath } = await downloadVoeWithMirrorFailover(voe, outputDir)
  const destPath = path.join(outputDir, fileName)
  if (downloadedPath !== destPath) {
    fs.rmSync(destPath, { force: true })
    fs.renameSync(downloadedPath, destPath)
  }
  if (!fs.existsSync(destPath) || !fs.statSync(destPath).size) {
    fs.rmSync(destPath, { force: true })
    throw new Error('Voe: archivo vacío tras la descarga')
  }
  return destPath
}

async function descargarServidorVideo(serverUrl, outputDir, fileName, servidor) {
  if (servidor === 'voe' && !/\.mp4(?:[?#]|$)/i.test(serverUrl)) {
    let voe
    try { voe = parseVoeUrl(serverUrl) } catch (_) {}
    if (voe) return descargarVoeTio(voe, outputDir, fileName)
  }

  const extraerCandidatos = (html) => {
    const encontrados = []
    const patrones = [
      /https?:\/\/[^"'\s<>]+\.mp4(?:\?[^"'\s<>]*)?/gi,
      /(?:file|src|source|url|video_url)\s*[:=]\s*["'](https?:\/\/[^"']+)["']/gi,
    ]
    for (const patron of patrones) {
      for (const match of html.matchAll(patron)) {
        const raw = match[1] || match[0]
        const url = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&')
        if (url.startsWith('http') && !encontrados.includes(url)) encontrados.push(url)
      }
    }
    return encontrados
  }

  let directUrl = /\.mp4(?:[?#]|$)/i.test(serverUrl) ? serverUrl : ''
  if (!directUrl) {
    const page = await axios.get(serverUrl, {
      headers: { ...HEADERS, Referer: servidor === 'voe' ? 'https://voe.sx/' : serverUrl },
      timeout: 15000,
      maxRedirects: 5,
      responseType: 'text',
    })
    const candidatos = extraerCandidatos(String(page.data || ''))
    directUrl = candidatos[0] || ''
  }
  if (!directUrl) throw new Error(`${servidor}: no se encontró un enlace MP4 directo`)

  return descargarUrlServidor(directUrl, serverUrl, outputDir, fileName, servidor)
}

// ─── Enviar episodio ──────────────────────────────────────────────────────────

function getSupportedServers(servers, fuente) {
  const allowed = fuente === 'latanime' ? LAT_SERVIDORES : TIO_SERVIDORES
  return servers
    .map(server => ({ ...server, nombre: detectarServidor(server.url, server.nombre) || server.nombre }))
    .filter(server => allowed.includes(server.nombre))
}

async function enviarEpisodio(chatIds, ep, conn, opts = {}) {
  const { titulo, epNum, epUrl, imgUrl, slug = '', fuente = 'tioanime', idioma = 'latino' } = ep
  const recipients = [...new Set((Array.isArray(chatIds) ? chatIds : [chatIds]).filter(Boolean))]
  if (!recipients.length) throw new Error('No hay grupos receptores configurados')
  // Reintento de la cola tras un fallo de conexión: no reenviar lo que ya
  // llegó (evita duplicados) y enviar solo lo que falta.
  const yaEnviado = opts.alreadySent || {}
  const originalYa = new Set(yaEnviado.original || [])
  const enviado360Ya = new Set(yaEnviado['360'] || [])
  const fileName = buildFileName(titulo, epNum, fuente, idioma, slug)
  
  // [CORRECCIÓN 2] Usar carpeta local segura para descargar y evitar ENOSPC
  const localTmp = TEMP_VIDEOS_DIR
  if (!fs.existsSync(localTmp)) fs.mkdirSync(localTmp, { recursive: true })
  
  const tmpDir = path.join(localTmp, `tio_${Date.now()}`)
  fs.mkdirSync(tmpDir, { recursive: true })

  try {
    let coverBuffer = null
    let centralCoverSent = false

    console.log(`[tioanime-notify] 🔎 Buscando servidores para "${titulo}" ep ${epNum}...`)
    const discovered = fuente === 'latanime' ? await scrapeServidoresLatAnime(epUrl) : await scrapeServidores(epUrl)
    const srvs = getSupportedServers(discovered, fuente)
    if (!srvs.length) {
      console.log(`[tioanime-notify] 📭 Sin servidores compatibles para "${titulo}" ep ${epNum}; se avisará únicamente al grupo central.`)
      try {
        await enviarConReintento(CENTRAL_CHAT_ID, {
          text: [
            '⚠️ *Episodio detectado sin servidor disponible*',
            '',
            `🎬 *${titulo}*`,
            `📋 Episodio: *${zeroPad(epNum)}*`,
            `📡 Fuente: *${fuente === 'latanime' ? 'LatAnime' : 'TioAnime'}*`,
            '',
            '_No se enviará a los demás grupos hasta que haya un servidor compatible._',
            epUrl ? `🔗 ${epUrl}` : '',
          ].filter(Boolean).join('\n'),
        })
      } catch (error) {
        console.error(`[tioanime-notify] No se pudo avisar al grupo central sobre ${titulo} ep ${epNum}: ${error.message}`)
        void reportTioError(conn, `Aviso central sin servidor — ${titulo} ep. ${epNum}`, error)
      }
      return false
    }

    // Avisar al central solo después de confirmar que existe un servidor compatible.
    try {
      const driveCover = await getDriveCover(titulo, slug, epNum)
      if (driveCover) {
        coverBuffer = driveCover
      } else {
        const anilistCover = await getAniListCover(titulo, slug, epNum)
        const coverUrl = anilistCover || imgUrl
        if (coverUrl) {
          const imgRes = await axios.get(coverUrl, { responseType: 'arraybuffer', headers: HEADERS, timeout: 10000 })
          coverBuffer = Buffer.from(imgRes.data)
        }
      }
      if (coverBuffer && recipients.includes(CENTRAL_CHAT_ID)) {
        try {
          await enviarConReintento(CENTRAL_CHAT_ID, {
            image: coverBuffer,
            hd: true,
          })
          centralCoverSent = true
        } catch (error) {
          console.error(`[tioanime-notify] No se pudo enviar la portada inicial al grupo central: ${error.message}`)
          void reportTioError(conn, `Portada inicial central — ${titulo} ep. ${epNum}`, error)
        }
      }
    } catch (error) {
      console.error(`[tioanime-notify] No se pudo obtener la portada de ${titulo}: ${error.message}`)
      void reportTioError(conn, `Portada — ${titulo} ep. ${epNum}`, error)
    }

    await new Promise(r => setTimeout(r, 15_000))
    const orden = ordenarServidores(srvs, fuente)
    let videoPath = null

    for (const srv of orden) {
      const nombreServidor = (srv.nombre || 'servidor').toUpperCase()
      try {
        const procesables = fuente === 'latanime' ? LAT_SERVIDORES : TIO_SERVIDORES
        if (!procesables.includes(srv.nombre)) continue
        console.log(`[tioanime-notify] 🔄 Conectando con [ ${nombreServidor} ]...`)

        if (srv.nombre === 'mega') videoPath = await descargarMega(srv.url, tmpDir, fileName)
        else if (srv.nombre === 'mediafire') videoPath = await descargarMediaFire(srv.url, tmpDir, fileName)
        else if (srv.nombre === 'yourupload') videoPath = await descargarYourUpload(srv.url, tmpDir, fileName)
        else videoPath = await descargarServidorVideo(srv.url, tmpDir, fileName, srv.nombre)

        if (videoPath) {
          const downloadedSize = fs.statSync(videoPath).size
          if (downloadedSize < MIN_EPISODE_SIZE_BYTES) {
            console.log(`[tioanime-notify] ⚠️ [ ${nombreServidor} ] archivo de ${fmtBytes(downloadedSize)} (< 5 MB); se descarta y se probará el siguiente servidor.`)
            fs.rmSync(videoPath, { force: true })
            videoPath = null
            continue
          }
          break // solo aceptar un archivo completo y de tamaño suficiente
        }
      } catch (err) {
        console.log(`[tioanime-notify] ⚠️ [ ${nombreServidor} ] falló: ${err.message}`)
        void reportTioError(conn, `Descarga desde ${nombreServidor} — ${titulo} ep. ${epNum}`, err)
        fs.readdirSync(tmpDir).forEach(f => {
          try { if (f !== 'cover.jpg') fs.unlinkSync(path.join(tmpDir, f)) } catch (_) {}
        })
      }
    }

    if (!videoPath) throw new Error('Todos los servidores fallaron')

    const videoSize = fs.statSync(videoPath).size
    const sizeMB = (videoSize / 1024 / 1024).toFixed(1)
    console.log(`[tioanime-notify] ✅ Descarga completa: ${fileName} (${sizeMB} MB) — preparando 360p antes de avisar...`)
    const fileName360 = build360FileName(fileName)
    const video360Path = path.join(tmpDir, fileName360)
    let originalSent = false
    try {
      console.log(`[tioanime-notify] ⚙️ Iniciando compresión /dw4 360p: ${fileName}`)
      await compressDw4(videoPath, video360Path, { label: 'DW4 TioAnime' })
      console.log(`[tioanime-notify] ✅ Compresión /dw4 360p terminada: ${fileName360}`)
      const video360Size = fs.statSync(video360Path).size
      const jpegThumbnail = await jpegThumbnailLibrary.createJpegThumbnail(videoPath)
      const jpegThumbnail360 = await jpegThumbnailLibrary.createJpegThumbnail(video360Path)

      if (!coverBuffer && imgUrl) {
        try {
          const imgRes = await axios.get(imgUrl, { responseType: 'arraybuffer', headers: HEADERS, timeout: 10000 })
          coverBuffer = Buffer.from(imgRes.data)
        } catch (_) {}
      }

      // Envío por destinatario: un grupo que falle no cancela a los demás ni
      // fuerza un reenvío completo (evita duplicados). Stream nuevo por envío:
      // la ruta se entrega como { url } para que Baileys abra un stream nuevo.
      const enviadosOriginal = []
      for (const chatId of recipients) {
        try {
          if (originalYa.has(chatId)) { enviadosOriginal.push(chatId); continue }
          if (coverBuffer && !(chatId === CENTRAL_CHAT_ID && centralCoverSent)) {
            try {
              await enviarConReintento(chatId, { image: coverBuffer, hd: true })
            } catch (coverError) {
              console.error(`[tioanime-notify] No se pudo enviar la portada a ${chatId}: ${coverError.message}`)
            }
          }
          await enviarConReintento(chatId, {
            document   : { url: videoPath },
            fileLength : videoSize,
            fileName,
            mimetype   : 'video/mp4',
            jpegThumbnail,
          })
          enviadosOriginal.push(chatId)
        } catch (sendError) {
          console.error(`[tioanime-notify] No se pudo enviar el original a ${chatId}: ${sendError.message}`)
          void reportTioError(conn, `Envío del original a ${chatId} — ${titulo} ep. ${epNum}`, sendError)
        }
      }
      if (enviadosOriginal.length === 0) {
        throw new Error('No se pudo enviar el video original a ningún destinatario')
      }
      originalSent = true
      console.log(`[tioanime-notify] 🚀 Enviado original a ${enviadosOriginal.length}/${recipients.length} grupo(s): ${fileName}`)

      const fallidos360 = []
      const enviados360 = []
      // Solo a los grupos que recibieron el original: sin original, el 360p
      // solo no sirve y el reintento entregaría todo junto.
      for (const chatId of enviadosOriginal) {
        if (enviado360Ya.has(chatId)) continue
        try {
          await enviarConReintento(chatId, {
            document   : { url: video360Path },
            fileLength : video360Size,
            fileName   : fileName360,
            mimetype   : 'video/mp4',
            jpegThumbnail: jpegThumbnail360,
          })
          enviados360.push(chatId)
        } catch (sendError) {
          fallidos360.push(chatId)
          console.error(`[tioanime-notify] No se pudo enviar la versión 360p a ${chatId}: ${sendError.message}`)
          void reportTioError(conn, `Envío 360p a ${chatId} — ${titulo} ep. ${epNum}`, sendError)
        }
      }
      if (fallidos360.length > 0) {
        // El original ya se entregó: avisar solo a los afectados y lanzar un
        // error de conexión para que la cola REINTENTE el episodio (sin
        // reenviar lo que ya llegó, vía tioAlreadySent) en lugar de darlo
        // por resuelto y perder el 360p para siempre.
        for (const chatId of fallidos360) {
          try {
            await enviarConReintento(chatId, {
              text: `⚠️ El original de *${titulo}* ep. *${zeroPad(epNum)}* se envió, pero falló la versión 360p.`,
            })
          } catch (noticeError) {
            console.error(`[tioanime-notify] No se pudo avisar del fallo 360p a ${chatId}: ${noticeError.message}`)
          }
        }
        const err360 = new Error(`Connection Closed: 360p no llegó a ${fallidos360.length}/${enviadosOriginal.length} grupo(s)`)
        err360.tioAlreadySent = { original: [...enviadosOriginal], '360': [...enviados360] }
        err360.tioRecipientNoticeSent = true
        throw err360
      } else {
        console.log(`[tioanime-notify] 🚀 Enviado /dw4 360p a ${enviadosOriginal.length} grupo(s): ${fileName360}`)
      }
    } catch (error) {
      const retryError = error instanceof Error ? error : new Error(String(error))
      console.error(`[tioanime-notify] No se pudo completar la entrega de ${fileName}: ${retryError.message}`)
      void reportTioError(conn, `Compresión o entrega — ${titulo} ep. ${epNum}`, retryError)
      // Si el error ya avisó a los afectados (fallo parcial del 360p), no
      // avisar de nuevo a todos los grupos.
      if (!retryError.tioRecipientNoticeSent) {
        try {
          for (const chatId of recipients) {
            try {
              await enviarConReintento(chatId, {
                text: originalSent
                  ? `⚠️ El original de *${titulo}* ep. *${zeroPad(epNum)}* se envió, pero falló la versión 360p.`
                  : `⚠️ No se pudieron completar los envíos de *${titulo}* ep. *${zeroPad(epNum)}*.`,
              })
            } catch (noticeError) {
              console.error(`[tioanime-notify] No se pudo notificar el fallo de envío a ${chatId}: ${noticeError.message}`)
              void reportTioError(conn, `Aviso de fallo de envío — ${titulo} ep. ${epNum}`, noticeError)
            }
          }
          retryError.tioRecipientNoticeSent = true
        } catch (noticeError) {
          console.error(`[tioanime-notify] No se pudo notificar el fallo: ${noticeError.message}`)
          void reportTioError(conn, `Aviso de fallo — ${titulo} ep. ${epNum}`, noticeError)
        }
      }
      throw retryError
    }

    return true
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (_) {}
  }
}

// ─── Cola ─────────────────────────────────────────────────────────────────────

// Episodio que falló de forma definitiva (sin servidores o todos fallaron):
// no se reencola en cada sondeo. Se reintenta solo después del TTL.
const FALLO_RETRY_TTL_MS = 6 * 60 * 60 * 1000
global.tioFailedEpisodes = global.tioFailedEpisodes || new Map()

function registrarFalloEpisodio(id) {
  if (!id) return
  if (global.tioFailedEpisodes.size > 500) {
    const oldest = global.tioFailedEpisodes.keys().next().value
    if (oldest !== undefined) global.tioFailedEpisodes.delete(oldest)
  }
  global.tioFailedEpisodes.set(id, Date.now())
}

function falloEpisodioReciente(id) {
  if (!id) return false
  const at = global.tioFailedEpisodes.get(id)
  if (at == null) return false
  if (Date.now() - at > FALLO_RETRY_TTL_MS) {
    global.tioFailedEpisodes.delete(id)
    return false
  }
  return true
}

async function procesarCola() {
  if (global.tioQueueRunning) return
  if (!global.tioEpisodeQueue.length) return
  global.tioQueueRunning = true

  const MAX_REINTENTOS   = 3
  const ESPERA_REINTENTO = 3 * 60_000
  const ESPERA_REQUEUEUE = 5 * 60_000

  try {
    while (global.tioEpisodeQueue.length > 0) {
      const item = global.tioEpisodeQueue[0]
      if (!item) { global.tioEpisodeQueue.shift(); continue }
      const { chatId, ep, manual = false } = item
      // Automáticos: destinatarios en vivo (un grupo que hizo tiostop no recibe
      // aunque el episodio ya estuviera encolado). Manuales: respetan su lista original.
      const recipients = manual ? (item.recipients ?? [chatId]) : getRecipientChatIds()
      const quitarItemActual = () => {
        const index = global.tioEpisodeQueue.indexOf(item)
        if (index !== -1) global.tioEpisodeQueue.splice(index, 1)
      }
      let intentos = 0
      let exito    = false
      let sinConexion = false

      while (intentos < MAX_REINTENTOS && !exito) {
        intentos++
        const connActivo = socketVivo()
        if (!connActivo) {
          // Sin conexión no se puede trabajar: pausar la cola y reanudar en 5 min
          // (el ítem queda en cabeza) en lugar de girar en falso para siempre.
          sinConexion = true
          break
        }
        global.tioCurrentJob = {
          titulo: ep.titulo,
          epNum: ep.epNum,
          fuente: ep.fuente || 'tioanime',
          intento: intentos,
          maxIntentos: MAX_REINTENTOS,
          recipientsCount: recipients.length,
          startedAt: Date.now(),
          manual,
        }
        try {
          const enviado = await enviarEpisodio(recipients, ep, connActivo, { alreadySent: item.alreadySent })
          if (!enviado) {
            // Sin servidores compatibles: no reenviar en cada sondeo durante 6 h.
            quitarItemActual()
            global.tioQueuedIds.delete(`${chatId}:${ep.id}`)
            if (!manual) registrarFalloEpisodio(ep.id)
            break
          }
          exito = true
          global.tioLastSent = {
            titulo: ep.titulo,
            epNum: ep.epNum,
            fuente: ep.fuente || 'tioanime',
            at: Date.now(),
            recipientsCount: recipients.length,
            manual,
          }
          if (!manual) {
            const seen = loadSeen()
            if (!seen[CENTRAL_CHAT_ID]) seen[CENTRAL_CHAT_ID] = []
            if (!seen[CENTRAL_CHAT_ID].includes(ep.id)) seen[CENTRAL_CHAT_ID].push(ep.id)
            if (seen[CENTRAL_CHAT_ID].length > 500) seen[CENTRAL_CHAT_ID] = seen[CENTRAL_CHAT_ID].slice(-500)
            saveSeen(seen)
            global.tioFailedEpisodes.delete(ep.id)
          }
          const state = loadState()
          for (const recipient of recipients) {
            if (state[recipient]) state[recipient].sentCount = (Number(state[recipient].sentCount) || 0) + 1
            const active = global.tioActiveChats.get(recipient)
            if (active) active.sentCount = state[recipient]?.sentCount || active.sentCount
          }
          saveState(state)
          quitarItemActual()
          global.tioQueuedIds.delete(`${chatId}:${ep.id}`)
        } catch (err) {
          void reportTioError(connActivo, `Cola de episodios — ${ep.titulo} ep. ${ep.epNum}`, err)
          // Lo que ya llegó (original/360p por grupo) se guarda en el ítem
          // para que el reintento no lo reenvíe.
          if (err.tioAlreadySent) item.alreadySent = err.tioAlreadySent
          const esConexion = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required/i.test(err.message)
          if (esConexion && intentos < MAX_REINTENTOS) {
            await new Promise(r => setTimeout(r, ESPERA_REINTENTO * intentos))
          } else if (esConexion) {
            quitarItemActual()
            global.tioEpisodeQueue.push({ chatId, ep, manual, recipients, alreadySent: item.alreadySent })
            await new Promise(r => setTimeout(r, ESPERA_REQUEUEUE))
            break
          } else {
            quitarItemActual()
            global.tioQueuedIds.delete(`${chatId}:${ep.id}`)
            // Fallo definitivo (no es de conexión): no reenviar en cada sondeo durante 6 h.
            if (!manual) registrarFalloEpisodio(ep.id)
            if (!err.tioRecipientNoticeSent) {
              try {
                for (const recipient of recipients) {
                  await enviarConReintento(recipient, { text: `❌ Error enviando *${ep.titulo}* ep *${zeroPad(ep.epNum)}*:\n${err.message}` })
                }
              } catch (_) {}
            }
          }
        }
      }
      global.tioCurrentJob = null
      if (sinConexion) {
        // El ítem sigue en cabeza: reanudar la cola sola cuando haya conexión.
        console.warn('[tioanime-notify] Conexión no disponible; la cola se reanudará en 5 minutos.')
        const reanudar = setTimeout(() => {
          procesarCola().catch(err => console.error(`[tioanime-notify] Error reanudando cola: ${err.message}`))
        }, ESPERA_REQUEUEUE)
        if (typeof reanudar.unref === 'function') reanudar.unref()
        break
      }
      if (global.tioEpisodeQueue.length > 0) await new Promise(r => setTimeout(r, QUEUE_DELAY))
    }
  } catch (fatalErr) {
    console.error(`[tioanime-notify] Error fatal en la cola: ${fatalErr.message}`)
    void reportTioError(global.tioConn, 'Error fatal en la cola', fatalErr)
  } finally {
    global.tioCurrentJob = null
    global.tioQueueRunning = false
  }
}

async function checkNuevosEpisodios(_chatId, conn) {
  const recipients = getRecipientChatIds()
  if (global.tioCheckingChats.has(CENTRAL_CHAT_ID)) return
  global.tioCheckingChats.add(CENTRAL_CHAT_ID)
  let lista = []
  let consultasCompletas = true
  try {
    const [tioRes, latRes] = await Promise.allSettled([
      fetchLatestEpisodes(),
      fetchLatestEpisodesLatAnime(),
    ])
    const checkedAt = Date.now()
    global.tioLastCheckAt = checkedAt
    global.tioCheckCount = (Number(global.tioCheckCount) || 0) + 1
    if (global.tioCentralTimer && global.tioCentralTimerInterval > 0) {
      global.tioNextCheckAt = checkedAt + global.tioCentralTimerInterval * 1000
    }
    for (const [key, source, result] of [['tioanime', 'TioAnime', tioRes], ['latanime', 'LatAnime', latRes]]) {
      const prev = global.tioSourceStatus[key] || { count: 0 }
      if (result.status === 'fulfilled') {
        lista = lista.concat(result.value)
        global.tioSourceStatus[key] = { status: 'ok', count: result.value.length, at: checkedAt, error: null }
      } else if (result.reason instanceof NotModified) {
        // El servidor confirma que la portada no cambió desde el último GET.
        global.tioSourceStatus[key] = { ...prev, status: '304', at: checkedAt, error: null }
      } else {
        consultasCompletas = false
        const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason))
        global.tioSourceStatus[key] = { ...prev, status: 'error', at: checkedAt, error: error.message.slice(0, 80) }
        console.error(`[tioanime-notify] ${source}: ${error.message}`)
        void reportTioError(conn, `Consulta de episodios ${source}`, error)
      }
    }
    if (!lista.length) return

    const seen = loadSeen()
    if (!seen[CENTRAL_CHAT_ID]) {
      if (!consultasCompletas) return
      seen[CENTRAL_CHAT_ID] = lista.map(ep => ep.id).slice(-500)
      saveSeen(seen)
      return
    }
    const nuevos = lista.filter(e => {
      const idAnterior = e.fuente === 'latanime' ? e.id.replace(/-(?:castellano|latino)$/, '') : e.id
      return !seen[CENTRAL_CHAT_ID].includes(e.id)
        && !seen[CENTRAL_CHAT_ID].includes(idAnterior)
        && !global.tioQueuedIds.has(`${CENTRAL_CHAT_ID}:${e.id}`)
        && !global.tioQueuedIds.has(`${CENTRAL_CHAT_ID}:${idAnterior}`)
        // Fallo definitivo reciente: no reenviar hasta que pase el TTL de 6 h.
        && !falloEpisodioReciente(e.id)
        && !falloEpisodioReciente(idAnterior)
    })
    if (!nuevos.length) return

    // Este resumen es informativo y debe llegar únicamente al grupo central.
    await avisarNuevosEpisodiosAlCentral(nuevos, conn)

    for (const ep of nuevos) {
      global.tioEpisodeQueue.push({ chatId: CENTRAL_CHAT_ID, ep, recipients })
      global.tioQueuedIds.add(`${CENTRAL_CHAT_ID}:${ep.id}`)
    }
    procesarCola().catch(err => console.error(`[tioanime-notify] Error procesando cola: ${err.message}`))
  } finally {
    global.tioCheckingChats.delete(CENTRAL_CHAT_ID)
  }
}

function iniciarSondeoCentral(conn, intervalSec, checkNow = true) {
  if (conn) global.tioConn = conn
  // No recrear el timer si ya existe con el mismo intervalo: restaurar para N
  // chats creaba y destruía N veces seguidas el sondeo en cada arranque.
  const cambioIntervalo = global.tioCentralTimerInterval !== intervalSec
  if (global.tioCentralTimer && !cambioIntervalo) {
    const connSondeo = socketVivo()
    if (checkNow && connSondeo) {
      checkNuevosEpisodios(CENTRAL_CHAT_ID, connSondeo).catch(err => {
        void reportTioError(connSondeo, 'Sondeo inicial central', err)
      })
    }
    return
  }
  if (global.tioCentralTimer) clearInterval(global.tioCentralTimer)
  global.tioCentralTimer = setInterval(() => {
    global.tioNextCheckAt = Date.now() + intervalSec * 1000
    const connSondeo = socketVivo()
    if (connSondeo) checkNuevosEpisodios(CENTRAL_CHAT_ID, connSondeo).catch(err => {
      void reportTioError(connSondeo, 'Sondeo automático central', err)
    })
  }, intervalSec * 1000)
  if (typeof global.tioCentralTimer.unref === 'function') global.tioCentralTimer.unref()
  global.tioCentralTimerInterval = intervalSec
  global.tioNextCheckAt = Date.now() + intervalSec * 1000
  const connSondeo = socketVivo()
  if (checkNow && connSondeo) checkNuevosEpisodios(CENTRAL_CHAT_ID, connSondeo).catch(err => {
    void reportTioError(connSondeo, 'Sondeo inicial central', err)
  })
}

function iniciarNotificador(chatId, conn, intervalSec = null, checkNow = true) {
  if (conn) global.tioConn = conn
  intervalSec = Number(intervalSec) || getGlobalIntervalSec()
  const state = loadState()
  const startedAt = Date.now()
  const sentCount = Number(state[chatId]?.sentCount) || 0
  global.tioActiveChats.set(chatId, { intervalSec, startedAt, sentCount })
  state[chatId] = { intervalSec, startedAt, sentCount }
  saveState(state)
  iniciarSondeoCentral(conn, intervalSec, checkNow)
}

function parseGroupTargetId(rawToken) {
  const cleaned = String(rawToken || '').trim().replace(/^[`'"<>]+|[`'"<>.,;]+$/g, '')
  if (!cleaned) return null
  if (/^[0-9]+(?:-[0-9]+)?@g\.us$/i.test(cleaned)) {
    return cleaned.toLowerCase()
  }
  if (/^[0-9]{8,}-[0-9]{6,}$/.test(cleaned)) {
    return `${cleaned}@g.us`
  }
  if (/^[0-9]{12,}$/.test(cleaned)) {
    return `${cleaned}@g.us`
  }
  return null
}

function parseStartArgs(rawText) {
  const tokens = String(rawText || '').trim().split(/\s+/).filter(Boolean)
  let targetGroupId = null
  let secondsArg = null
  let invalidToken = null

  for (const token of tokens) {
    const groupId = parseGroupTargetId(token)
    if (groupId && !targetGroupId) {
      targetGroupId = groupId
      continue
    }
    if (/^\d+$/.test(token) && secondsArg === null) {
      secondsArg = Number.parseInt(token, 10)
      continue
    }
    invalidToken = token
  }

  return { targetGroupId, secondsArg, invalidToken }
}

function detenerNotificador(chatId) {
  const entry = global.tioActiveChats.get(chatId)
  if (entry) global.tioActiveChats.delete(chatId)
  const pendientes = global.tioEpisodeQueue.filter(item => item.chatId === chatId)
  global.tioEpisodeQueue = global.tioEpisodeQueue.filter(item => item.chatId !== chatId)
  for (const item of pendientes) global.tioQueuedIds.delete(`${chatId}:${item.ep.id}`)
  for (const item of global.tioEpisodeQueue) {
    if (Array.isArray(item.recipients)) {
      item.recipients = item.recipients.filter(id => id !== chatId)
    }
  }
  const state = loadState()
  delete state[chatId]
  saveState(state)
}

function restaurarNotificadores(conn) {
  const state = loadState()
  for (const chatId of Object.keys(state)) {
    if (chatId === '__config') continue
    if (!global.tioActiveChats.has(chatId)) {
      iniciarNotificador(chatId, conn, getGlobalIntervalSec(), false)
    }
  }
}

if (!global.tioWatchdog) {
  global.tioWatchdog = setInterval(() => {
    const conn = socketVivo()
    if (!conn) return
    const state = loadState()
    for (const chatId of Object.keys(state)) {
      if (chatId === '__config') continue
      if (!global.tioActiveChats.has(chatId)) {
        iniciarNotificador(chatId, conn, getGlobalIntervalSec(), false)
      }
    }
  }, 2 * 60 * 1000)
  if (typeof global.tioWatchdog.unref === 'function') global.tioWatchdog.unref()
}

const handler = async (m, { conn, text, usedPrefix, command, isOwner }) => {
  if (conn) global.tioConn = conn
  // Comprobar restauración como máximo una vez por minuto: este hook corre en cada mensaje.
  const ahora = Date.now()
  if (ahora - (global.tioRestoreCheckAt || 0) >= 60_000) {
    global.tioRestoreCheckAt = ahora
    restaurarNotificadores(conn)
  }

  const COMANDOS_OWNER = ['tiostart', 'tiostop', 'tiointerval', 'tioflush', 'tiounblock', 'tioexample', 'latexample', 'tiocheck']
  if (COMANDOS_OWNER.includes(command) && !isOwner) {
    return conn.sendMessage(m.chat, { text: '⛔ Solo el *owner* puede usar este comando.' }, { quoted: m })
  }

  if (command === 'tiostart') {
    const { targetGroupId, secondsArg, invalidToken } = parseStartArgs(text)
    if (invalidToken) {
      return m.reply(`❌ ID de grupo no válido: \`${invalidToken}\`\nUsa un ID de grupo terminado en \`@g.us\` (ej: \`${usedPrefix}tiostart 120363410712581446@g.us\`).`)
    }
    const targetChatId = targetGroupId || m.chat
    const responseChatId = targetGroupId ? CENTRAL_CHAT_ID : m.chat
    const quoteOpt = responseChatId === m.chat ? { quoted: m } : {}
    const intervalSec = Number.isInteger(secondsArg) && secondsArg >= MIN_INTERVAL_SECONDS && secondsArg <= MAX_INTERVAL_SECONDS
      ? secondsArg
      : getGlobalIntervalSec()
    iniciarNotificador(targetChatId, conn, intervalSec, false)
    let tio = [], lat = []
    try {
      tio = await fetchLatestEpisodes()
      lat = await fetchLatestEpisodesLatAnime()
      const fetchedAt = Date.now()
      global.tioSourceStatus.tioanime = { status: 'ok', count: tio.length, at: fetchedAt, error: null }
      global.tioSourceStatus.latanime = { status: 'ok', count: lat.length, at: fetchedAt, error: null }
      const lista = [...tio, ...lat]
      const seen  = loadSeen()
      if (!seen[CENTRAL_CHAT_ID]) {
        seen[CENTRAL_CHAT_ID] = lista.map(ep => ep.id).slice(-500)
      }
      saveSeen(seen)
    } catch (err) {
      void reportTioError(conn, `Activación del notificador en ${targetChatId}`, err)
    }
    await conn.sendMessage(responseChatId, {
      text: `✅ *Notificador TioAnime + LatAnime activado*\n\n┃ ⏱️ *Intervalo:* \`${formatInterval(intervalSec)}\`\n┃ 🇯🇵 *TioAnime* — \`Sub japonés\`\n┃ 🇲🇽🇪🇸 *LatAnime* — \`Latino / Castellano\`\n┃ 💬 *Chat Activo*\n📋 *${tio.length}* ep TioAnime - *${lat.length}* ep LatAnime\n> registrados como base. Solo los nuevos se enviarán.\n*Usa \`${usedPrefix}tiostop\` para detener*\n*Usa \`${usedPrefix}tiostatus\` para ver el estado*`
    }, quoteOpt)
    return
  }

  if (command === 'tiostop') {
    const rawArg = String(text || '').trim()
    const targetGroupId = rawArg ? parseGroupTargetId(rawArg) : null
    if (rawArg && !targetGroupId) {
      return m.reply(`❌ ID de grupo no válido: \`${rawArg}\`\nUsa un ID de grupo terminado en \`@g.us\` (ej: \`${usedPrefix}tiostop 120363410712581446@g.us\`).`)
    }
    const targetChatId = targetGroupId || m.chat
    const responseChatId = targetGroupId ? CENTRAL_CHAT_ID : m.chat
    const quoteOpt = responseChatId === m.chat ? { quoted: m } : {}
    if (targetChatId === CENTRAL_CHAT_ID) return m.reply(`ℹ️ El grupo central es receptor permanente; su sondeo no se detiene con este comando.`)
    const entry = global.tioActiveChats.get(targetChatId) || loadState()[targetChatId]
    if (!entry) return m.reply(`ℹ️ El notificador no estaba activo.`)
    const activeTime = formatActiveTime(entry.startedAt)
    const sentCount = Number(entry.sentCount) || 0
    detenerNotificador(targetChatId)
    await conn.sendMessage(responseChatId, {
      text: `🛑 *Notificador detenido*\n\n ├ Activo: *${activeTime}*\n └ Avisos enviados: *${sentCount}*\n\n*Usa ${usedPrefix}tiostart para reactivarlo.*`
    }, quoteOpt)
    return
  }

  if (command === 'tiostatus') {
    const now = Date.now()
    const state = loadState()
    const entry = global.tioActiveChats.get(m.chat) || state[m.chat] || null
    const recipientsLive = getRecipientChatIds()
    const isRecipientChat = recipientsLive.includes(m.chat)
    const colaGlobal = global.tioEpisodeQueue
    const colaEsteChat = colaGlobal.filter(item =>
      item.chatId === m.chat
      || (Array.isArray(item.recipients) && item.recipients.includes(m.chat))
      || (!item.manual && isRecipientChat),
    )
    const seenList = loadSeen()[CENTRAL_CHAT_ID] || []
    const vistosLat = seenList.filter(id => String(id).startsWith('lat-')).length
    const vistosTio = seenList.length - vistosLat
    const fallosActivos = countActiveFailedEpisodes()
    const gruposActivos = await describeRecipientGroups(conn, m.chat)

    const sondeoActivo = Boolean(global.tioCentralTimer)
    const escaneando = global.tioCheckingChats.has(CENTRAL_CHAT_ID)
    const intervalSec = global.tioCentralTimerInterval || getGlobalIntervalSec()
    const intervaloTexto = intervalSec >= 60 && intervalSec % 60 === 0
      ? `\`${formatInterval(intervalSec)}\` (${intervalSec}s)`
      : `\`${formatInterval(intervalSec)}\``
    const estadoSondeo = !sondeoActivo
      ? '🔴 Inactivo'
      : escaneando ? '✅ Activo (escaneando ahora...)' : '✅ Activo (en espera)'
    const ultimoChequeo = global.tioLastCheckAt
      ? `hace ${formatDurationDetailed(now - global.tioLastCheckAt)} (${formatClockLima(global.tioLastCheckAt)}) · #${global.tioCheckCount}`
      : 'pendiente'
    const proximoChequeo = !sondeoActivo
      ? 'detenido'
      : escaneando
        ? 'en curso...'
        : global.tioNextCheckAt > now
          ? `en ${formatDurationDetailed(global.tioNextCheckAt - now)} (${formatClockLima(global.tioNextCheckAt)})`
          : 'inminente'

    const sondeoLines = [
      '╭━━━〔 ⚙️ *SONDEO CENTRAL* 〕━━━⬣',
      `┃ • *Estado:* ${estadoSondeo}`,
      `┃ • *Intervalo:* ${intervaloTexto} │ *Watchdog:* ${global.tioWatchdog ? '✅' : '🔴'}`,
      `┃ • *Último chequeo:* ${ultimoChequeo}`,
      `┃ • *Próximo chequeo:* ${proximoChequeo}`,
      `┃ • ${formatSourceStatusLine('🇯🇵 *TioAnime*', global.tioSourceStatus?.tioanime)}`,
      `┃ • ${formatSourceStatusLine('🇲🇽🇪🇸 *LatAnime*', global.tioSourceStatus?.latanime)}`,
      '╰━━━━━━━━━━━━━━━━━━━━━━⬣',
    ]

    const currentJob = global.tioCurrentJob
    const lastSent = global.tioLastSent
    const colaLines = [
      '╭━━━〔 📦 *COLA Y PROCESO* 〕━━━⬣',
      `┃ • *Procesando:* ${global.tioQueueRunning ? '🔵 Sí' : '⚪ No'}`,
    ]
    if (currentJob) {
      const srcTag = currentJob.fuente === 'latanime' ? 'LatAnime' : 'TioAnime'
      colaLines.push(
        `┃ • *En curso:* *${currentJob.titulo}* Ep ${zeroPad(currentJob.epNum)} [${srcTag}] (intento ${currentJob.intento}/${currentJob.maxIntentos} · ${formatDurationDetailed(now - currentJob.startedAt)} · ${currentJob.recipientsCount} grupo${currentJob.recipientsCount === 1 ? '' : 's'})`,
      )
    }
    colaLines.push(
      `┃ • *Cola global:* *${colaGlobal.length}* pendiente(s) │ *Este chat:* *${colaEsteChat.length}*`,
      `┃ • *Fallos en enfriamiento (6h):* *${fallosActivos}*`,
      `┃ • *Base vistos:* *${seenList.length}* (*${vistosTio}* TioAnime · *${vistosLat}* LatAnime)`,
    )
    if (lastSent) {
      const lastSrc = lastSent.fuente === 'latanime' ? 'LatAnime' : 'TioAnime'
      colaLines.push(
        `┃ • *Último enviado:* *${lastSent.titulo}* Ep ${zeroPad(lastSent.epNum)} [${lastSrc}] (hace ${formatDurationDetailed(now - lastSent.at)} · ${lastSent.recipientsCount} grupo${lastSent.recipientsCount === 1 ? '' : 's'})`,
      )
    }
    colaLines.push('╰━━━━━━━━━━━━━━━━━━━━━━⬣')

    const rolChat = m.chat === CENTRAL_CHAT_ID
      ? '🎯 Receptor central permanente'
      : entry ? '✅ Receptor activo' : '⚪ No registrado'
    const chatLines = [
      '╭━━━〔 💬 *ESTE CHAT* 〕━━━⬣',
      `┃ • *Rol:* ${rolChat}`,
      `┃ • *ID:* \`${m.chat}\``,
    ]
    if (entry) {
      const activoHace = entry.startedAt ? formatDurationDetailed(now - Number(entry.startedAt)) : 'N/D'
      chatLines.push(`┃ • *Activo hace:* ${activoHace} │ *Avisos enviados:* *${Number(entry.sentCount) || 0}*`)
    }
    chatLines.push('╰━━━━━━━━━━━━━━━━━━━━━━⬣')

    const sections = [
      '📡 *Estado Notificador TioAnime + LatAnime*',
      sondeoLines.join('\n'),
      colaLines.join('\n'),
      chatLines.join('\n'),
      `🎯 *Grupos activos (${gruposActivos.length}):*\n${gruposActivos.join('\n')}`,
    ]

    if (colaGlobal.length > 0) {
      const preview = colaGlobal.slice(0, 5).map((item, idx) => {
        const srcTag = item.ep?.fuente === 'latanime' ? 'LatAnime' : 'TioAnime'
        const manualTag = item.manual ? ' [manual]' : ''
        const destCount = item.manual ? (item.recipients?.length || 1) : recipientsLive.length
        return `${idx + 1}. *${item.ep.titulo}* Ep ${zeroPad(item.ep.epNum)} [${srcTag}]${manualTag} → ${destCount} grupo${destCount === 1 ? '' : 's'}`
      })
      if (colaGlobal.length > 5) {
        preview.push(`_... y ${colaGlobal.length - 5} más (usa \`${usedPrefix}tioqueue\`)_`)
      }
      sections.push(`⏳ *Próximos en cola (${colaGlobal.length}):*\n${preview.join('\n')}`)
    }

    return m.reply(sections.join('\n\n'))
  }

  if (command === 'tioqueue') {
    if (!global.tioEpisodeQueue.length) return m.reply(`✅ Cola vacía.`)
    return m.reply(`📋 *Cola (${global.tioEpisodeQueue.length}):*\n\n` + global.tioEpisodeQueue.map((i, n) => `${n + 1}. *${i.ep.titulo}* ep ${zeroPad(i.ep.epNum)} [${i.chatId === m.chat ? 'este chat' : 'otro chat'}]`).join('\n'))
  }

  if (command === 'tioflush') {
    const antes = global.tioEpisodeQueue.length
    const eliminados = global.tioEpisodeQueue.filter(i => i.chatId === m.chat)
    global.tioEpisodeQueue = global.tioEpisodeQueue.filter(i => i.chatId !== m.chat)
    for (const item of eliminados) global.tioQueuedIds.delete(`${item.chatId}:${item.ep.id}`)
    return m.reply(`🗑️ *${antes - global.tioEpisodeQueue.length}* episodio(s) eliminado(s).`)
  }

  if (command === 'tiounblock') {
    const estaba = global.tioQueueRunning
    if (global.tioEpisodeQueue.length > 0) {
      await m.reply(`🔓 Cola desbloqueada${estaba ? ' (estaba trabada)' : ''}.\n▶️ Reanudando ${global.tioEpisodeQueue.length} episodio(s)...`)
      if (!estaba) procesarCola().catch(e => console.error(`[tioanime-notify] Error reanudando cola: ${e.message}`))
    } else {
      await m.reply(`🔓 Cola desbloqueada${estaba ? ' (estaba trabada)' : ''}.\nℹ️ No hay episodios pendientes.`)
    }
    return
  }

  if (command === 'tiocheck') {
    await m.reply(`🔍 Chequeando TioAnime...`)
    try {
      await checkNuevosEpisodios(m.chat, conn)
      if (!global.tioEpisodeQueue.some(i => i.chatId === m.chat)) await m.reply(`✅ Sin episodios nuevos.`)
    } catch (err) {
      void reportTioError(conn, `Chequeo manual solicitado en ${m.chat}`, err)
      await m.reply(`❌ Error: ${err.message}`)
    }
    return
  }

  if (command === 'tiointerval') {
    const seconds = parseIntervalInput(text)
    if (!Number.isInteger(seconds) || seconds < MIN_INTERVAL_SECONDS || seconds > MAX_INTERVAL_SECONDS) return m.reply(`❌ Usa entre *${MIN_INTERVAL_SECONDS} segundos* y *${MAX_INTERVAL_SECONDS / 60} minutos*.\nEjemplos: *${usedPrefix}tiointerval 60s* o *${usedPrefix}tiointerval 10m*`)
    if (!global.tioActiveChats.has(m.chat)) return m.reply(`⚠️ Usa *${usedPrefix}tiostart* primero.`)
    setGlobalIntervalSec(seconds)
    const registrados = Object.keys(loadState()).filter(chatId => chatId !== '__config')
    for (const chatId of registrados) {
      iniciarNotificador(chatId, conn, seconds, false)
    }
    return m.reply(`⏱️ Intervalo global actualizado a *${formatInterval(seconds)}* para *${registrados.length}* chat(s) registrado(s).`)
  }

  if (command === 'tioexample') {
    const raw = text?.trim() || ''
    const num = parseInt(raw)

    let lista = []
    try {
      lista = await fetchLatestEpisodes()
      if (!lista.length) return m.reply(`❌ Sin episodios de TioAnime disponibles. Intenta más tarde.`)
    } catch (err) { return m.reply(`❌ Error: ${err.message}`) }

    // Sin número: lista de los 10 más recientes para elegir (con botones en móvil)
    if (!raw) {
      const top = lista.slice(0, 10)
      const textoLista = `📋 *10 episodios más recientes (TioAnime):*\n\n` + top.map((e, i) => `${i + 1}. *${e.titulo}* — Ep ${zeroPad(e.epNum)}`).join('\n') + `\n\n👉 Para enviar uno, usa *${usedPrefix}tioexample <número>*\nEj: *${usedPrefix}tioexample 3* envía el #3 de la lista.`
      let isMobile = true
      try { const device = getDevice(m.key.id); isMobile = device !== 'desktop' && device !== 'web' } catch { /* por defecto botones */ }
      if (isMobile) {
        try {
          const interactiveMessage = {
            body: { text: `📋 *10 episodios más recientes (TioAnime):*\n\nToca un episodio para enviarlo.` },
            footer: { text: `${global.wm || 'Rikka-TakaradaMD'}` },
            header: { title: '*TioAnime*', hasMediaAttachment: false },
            nativeFlowMessage: {
              buttons: [{
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                  title: 'Elegir episodio',
                  sections: [{
                    title: 'Más recientes',
                    highlight_label: '',
                    rows: top.map((e, i) => ({
                      header: `${e.titulo}`.substring(0, 60),
                      title: `Episodio ${zeroPad(e.epNum)}`,
                      description: 'Toca para enviar este episodio',
                      id: `${usedPrefix}tioexample ${i + 1}`
                    }))
                  }]
                })
              }],
              messageParamsJson: ''
            }
          }
          const msg = generateWAMessageFromContent(
            m.chat,
            { viewOnceMessage: { message: { messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 }, interactiveMessage } } },
            { userJid: conn.user.jid, quoted: m }
          )
          await conn.relayMessage(m.chat, msg.message, { messageId: msg.key.id })
          return
        } catch (err) { console.error(`[tioanime-notify] Error al enviar lista con botones: ${err.message}`) }
      }
      return m.reply(textoLista)
    }

    // Con número: envía solo ese episodio de la lista
    if (!Number.isInteger(num) || num < 1 || num > 10) return m.reply(`❌ Usa un número del *1* al *10*.\nEj: *${usedPrefix}tioexample 3*`)
    const ep = lista[num - 1]
    if (!ep) return m.reply(`❌ No hay episodio #${num} en la lista de los 10 más recientes.`)
    const queueId = `${m.chat}:${ep.id}`
    if (global.tioQueuedIds.has(queueId)) return m.reply(`⏳ *${ep.titulo}* — Ep ${zeroPad(ep.epNum)} ya está en cola.`)
    const recipients = m.chat === CENTRAL_CHAT_ID ? getRecipientChatIds() : [m.chat]
    global.tioEpisodeQueue.push({ chatId: m.chat, ep, manual: true, recipients })
    global.tioQueuedIds.add(queueId)
    await m.reply(`📤 Enviando *${ep.titulo}* — Ep ${zeroPad(ep.epNum)}...`)
    procesarCola().catch(e => console.error(`[tioanime-notify] Error en tioexample: ${e.message}`))
    return
  }

  if (command === 'latexample') {
    const raw = text?.trim() || ''
    const num = parseInt(raw)

    let lista = []
    try {
      lista = await fetchLatestEpisodesLatAnime()
      if (!lista.length) return m.reply(`❌ Sin episodios de LatAnime disponibles. Intenta más tarde.`)
    } catch (err) { return m.reply(`❌ Error: ${err.message}`) }

    // Sin número: lista de los 10 más recientes para elegir (con botones en móvil)
    if (!raw) {
      const top = lista.slice(0, 10)
      const textoLista = `📋 *10 episodios más recientes (LatAnime):*\n\n` + top.map((e, i) => `${i + 1}. *${e.titulo}* — Ep ${zeroPad(e.epNum)}`).join('\n') + `\n\n👉 Para enviar uno, usa *${usedPrefix}latexample <número>*\nEj: *${usedPrefix}latexample 3* envía el #3 de la lista.`
      let isMobile = true
      try { const device = getDevice(m.key.id); isMobile = device !== 'desktop' && device !== 'web' } catch { /* por defecto botones */ }
      if (isMobile) {
        try {
          const interactiveMessage = {
            body: { text: `📋 *10 episodios más recientes (LatAnime):*\n\nToca un episodio para enviarlo.` },
            footer: { text: `${global.wm || 'Rikka-TakaradaMD'}` },
            header: { title: '*LatAnime*', hasMediaAttachment: false },
            nativeFlowMessage: {
              buttons: [{
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                  title: 'Elegir episodio',
                  sections: [{
                    title: 'Más recientes',
                    highlight_label: '',
                    rows: top.map((e, i) => ({
                      header: `${e.titulo}`.substring(0, 60),
                      title: `Episodio ${zeroPad(e.epNum)}`,
                      description: 'Toca para enviar este episodio',
                      id: `${usedPrefix}latexample ${i + 1}`
                    }))
                  }]
                })
              }],
              messageParamsJson: ''
            }
          }
          const msg = generateWAMessageFromContent(
            m.chat,
            { viewOnceMessage: { message: { messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 }, interactiveMessage } } },
            { userJid: conn.user.jid, quoted: m }
          )
          await conn.relayMessage(m.chat, msg.message, { messageId: msg.key.id })
          return
        } catch (err) { console.error(`[tioanime-notify] Error al enviar lista con botones: ${err.message}`) }
      }
      return m.reply(textoLista)
    }

    // Con número: envía solo ese episodio de la lista
    if (!Number.isInteger(num) || num < 1 || num > 10) return m.reply(`❌ Usa un número del *1* al *10*.\nEj: *${usedPrefix}latexample 3*`)
    const ep = lista[num - 1]
    if (!ep) return m.reply(`❌ No hay episodio #${num} en la lista de los 10 más recientes.`)
    const queueId = `${m.chat}:${ep.id}`
    if (global.tioQueuedIds.has(queueId)) return m.reply(`⏳ *${ep.titulo}* — Ep ${zeroPad(ep.epNum)} ya está en cola.`)
    const recipients = m.chat === CENTRAL_CHAT_ID ? getRecipientChatIds() : [m.chat]
    global.tioEpisodeQueue.push({ chatId: m.chat, ep, manual: true, recipients })
    global.tioQueuedIds.add(queueId)
    await m.reply(`📤 Enviando *${ep.titulo}* — Ep ${zeroPad(ep.epNum)}...`)
    procesarCola().catch(e => console.error(`[tioanime-notify] Error en latexample: ${e.message}`))
    return
  }
}

handler.command = /^(tiostart|tiostop|tiostatus|tiocheck|tioqueue|tioflush|tiounblock|tiointerval|tioexample|latexample)$/i
handler.tags    = ['anime', 'notificaciones']
handler.help    = ['tiostart [id_grupo|segundos]', 'tiostop [id_grupo]', 'tiostatus', 'tiocheck', 'tioqueue', 'tioflush', 'tiounblock', 'tiointerval <segundos>', 'tioexample [N]', 'latexample [N]']

handler.before = async (m, { conn }) => {
  if (conn) global.tioConn = conn
  // Mismo freno que en el handler: este gancho corre en cada mensaje del bot.
  const ahora = Date.now()
  if (ahora - (global.tioRestoreCheckAt || 0) >= 60_000) {
    global.tioRestoreCheckAt = ahora
    restaurarNotificadores(conn)
  }
  if (conn && !global.tioCentralTimer) iniciarSondeoCentral(conn, getGlobalIntervalSec())
}

// El grupo central activa el sondeo automáticamente, aunque no haya otros grupos suscritos.
if (global.conn) {
  global.tioConn = global.conn
  restaurarNotificadores(global.conn)
  if (!global.tioCentralTimer) iniciarSondeoCentral(global.conn, getGlobalIntervalSec())
}

export default handler

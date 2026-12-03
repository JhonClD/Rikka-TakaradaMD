import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import os from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { randomUUID } from 'crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_TEST_CONTEXT = Boolean(process.env.NODE_TEST_CONTEXT)
const TMP_DIR   = join(__dirname, '../tmp/cr-notify')
const DB_PATH   = join(TMP_DIR, 'crunchyroll-seen.json')
const CFG_PATH  = join(TMP_DIR, 'crunchyroll-cfg.json')
const CRED_CACHE_PATH = join(TMP_DIR, 'crunchyroll-creds-cache.json')
const LOCAL_CREDENTIALS_PATH = join(__dirname, 'credentials.tv.json')

if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
try { chmodSync(TMP_DIR, 0o700) } catch {}
for (const sensitivePath of [DB_PATH, CFG_PATH, CRED_CACHE_PATH, LOCAL_CREDENTIALS_PATH]) {
  if (existsSync(sensitivePath)) {
    try { chmodSync(sensitivePath, 0o600) } catch {}
  }
}

const CR_BASE    = 'https://www.crunchyroll.com'
const CR_BETA    = 'https://beta-api.crunchyroll.com'
const CR_AUTH_ENDPOINTS = [`${CR_BETA}/auth/v1/token`, `${CR_BASE}/auth/v1/token`]
const CR_RSS     = 'https://feeds.feedburner.com/crunchyroll/rss/anime'

const CRUNCHYROLL_RS_ARTIFACTS = 'https://raw.githubusercontent.com/crunchy-labs/artifacts/main/credentials.json'
const CREDENTIALS_TV_URL = 'https://raw.githubusercontent.com/vitalygashkov/crextractor/refs/heads/main/credentials.tv.json'
const CREDENTIALS_MOBILE_URL = 'https://raw.githubusercontent.com/vitalygashkov/crextractor/refs/heads/main/credentials.mobile.json'

// Respaldo actualizado a Crunchyroll Android TV v3.81.0 (build 22375) + cliente Web para etp_rt.
const FALLBACK_CLIENT_ID = 'szrlf8xrlwge22mym1zg'
const FALLBACK_CLIENT_SECRET = 'G0IDpzhSwICbTYDiS2dGMwicTw8eUMI0'
const BASIC_ANON_FALLBACK = 'Basic c3pybGY4eHJsd2dlMjJteW0xemc6RzBJRHB6aFN3SUNiVFlEaVMyZEdNd2ljVHc4ZVVNSTA='
const BASIC_AUTH_FALLBACK = BASIC_ANON_FALLBACK
const WEB_BASIC_AUTH = 'Basic bm9haWhkZXZtXzZpeWcwYThsMHE6'
const CR_UA_FALLBACK = 'Crunchyroll/ANDROIDTV/3.81.0_22375 (Android 16; en-US; sdk_gphone64_x86_64)'
const CR_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

function envNum(name, def, min = 0) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return def
  const n = Number(raw)
  return Number.isFinite(n) && n >= min ? n : def
}

const SEND_JID_DELAY_MS = envNum('CR_SEND_JID_DELAY_MS', 1500, 0)
const SEND_DELAY_MS     = envNum('CR_SEND_DELAY_MS', 1000, 0)
const BROWSE_TIMEOUT_MS = envNum('CR_BROWSE_TIMEOUT_MS', 20000, 1000)

let DEVICE_ID = (() => {
  if (IS_TEST_CONTEXT) return randomUUID()
  try {
    const cfg = loadCfg()
    if (cfg.deviceId) return cfg.deviceId
    const uuid = randomUUID()
    cfg.deviceId = uuid
    saveCfg(cfg)
    return uuid
  } catch {
    return randomUUID()
  }
})()

const ANON_ETP_ID = randomUUID()

const DEVICE_TYPE = 'ANDROIDTV'
const DEVICE_NAME = 'emu64xa'
const MAX_SEEN    = 500
const CREDENTIAL_CACHE_MS = 6 * 60 * 60_000
const CREDENTIAL_RETRY_MS = 15 * 60_000
const COOKIE_TTL = 6 * 60 * 60_000
const HEALTH_INTERVAL_MS = 30 * 60_000

let BASIC_ANON = BASIC_ANON_FALLBACK
let BASIC_AUTH = BASIC_AUTH_FALLBACK
let CLIENT_ID = FALLBACK_CLIENT_ID
let CLIENT_SECRET = FALLBACK_CLIENT_SECRET
let CR_UA = CR_UA_FALLBACK
let _credCache = { exp: 0, source: 'fallback', lastError: null }
let _credRefresh = null

const delay = ms => new Promise(r => setTimeout(r, ms))

// Cliente HTTP diferido: el notifier no debe caerse al importar si falta el binario nativo de Impit.
let impitClientPromise = null
async function getImpitClient() {
  if (!impitClientPromise) {
    impitClientPromise = import('impit')
      .then(({ Impit }) => new Impit({ browser: 'chrome' }))
      .catch(error => {
        console.warn(`[CR-Notify] impit no disponible; usando fetch nativo como respaldo: ${error.message}`)
        return null
      })
  }
  return impitClientPromise
}

async function fetchWithImpit(url, options = {}) {
  const client = await getImpitClient()
  return client ? client.fetch(url, options) : globalThis.fetch(url, options)
}

function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf-8')
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, path)
}

export function isValidBasicCredential(value) {
  if (typeof value !== 'string' || !/^Basic [A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 512) return false
  try {
    const decoded = Buffer.from(value.slice(6), 'base64').toString('utf8')
    const separator = decoded.indexOf(':')
    return separator > 0 && separator < decoded.length - 1 && !/[\u0000-\u001f\u007f]/.test(decoded)
  } catch { return false }
}

export function extractBasicClientPair(basicHeader) {
  if (!isValidBasicCredential(basicHeader)) return null
  try {
    const decoded = Buffer.from(basicHeader.slice(6), 'base64').toString('utf8')
    const separator = decoded.indexOf(':')
    if (separator <= 0 || separator >= decoded.length - 1) return null
    return {
      clientId: decoded.slice(0, separator),
      clientSecret: decoded.slice(separator + 1),
    }
  } catch {
    return null
  }
}

function parseClientVersion(value, versionCode = null) {
  if (typeof value !== 'string' || !value.trim() || value.length > 48) return null
  const trimmed = value.trim()
  const parenMatch = trimmed.match(/^((?:\d+\.){1,3}\d+)\s*\((\d{2,10})\)$/)
  if (parenMatch) return { version: parenMatch[1], build: parenMatch[2] }
  const plainMatch = trimmed.match(/^((?:\d+\.){1,3}\d+)(?:[_-](\d{2,10}))?$/)
  if (!plainMatch) return null
  const build = plainMatch[2] || (versionCode && /^\d{2,10}$/.test(String(versionCode).trim()) ? String(versionCode).trim() : null)
  return build ? { version: plainMatch[1], build } : null
}

function buildUserAgent(version, build, platform = 'ANDROIDTV') {
  return `Crunchyroll/${platform}/${version}_${build} (Android 16; en-US; sdk_gphone64_x86_64)`
}

function buildBasicAuth(clientId, clientSecret) {
  if (typeof clientId !== 'string' || typeof clientSecret !== 'string') return null
  if (!clientId || !clientSecret || clientId.length > 128 || clientSecret.length > 128) return null
  if (/[\u0000-\u001f\u007f]/.test(clientId + clientSecret)) return null
  const b64 = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  return isValidBasicCredential(b64) ? b64 : null
}

/**
 * Normaliza tanto el esquema de `crunchy-labs/artifacts` (`{ android_tv: { client_id, client_secret, basic_auth_token, version, version_code } }`)
 * como el de `vitalygashkov/crextractor` (`{ version: "3.76.0 (22366)", id, secret, encoded, authorization }`).
 */
export function parseCrunchyrollCredentialsPayload(credentials) {
  if (!credentials || typeof credentials !== 'object') {
    throw new Error('JSON de credenciales vacío')
  }

  // Esquema crunchy-labs/artifacts (crunchyroll-rs): { android_tv: {...}, android_phone: {...} }
  const profileEntry = credentials.android_tv
    ? { data: credentials.android_tv, platform: 'ANDROIDTV' }
    : credentials.android_phone
      ? { data: credentials.android_phone, platform: 'ANDROID' }
      : null

  if (profileEntry && typeof profileEntry.data === 'object') {
    const p = profileEntry.data
    const client = parseClientVersion(p.version, p.version_code || p.build)
    if (!client) throw new Error('versión inválida')
    const rawToken = typeof p.basic_auth_token === 'string' && p.basic_auth_token.trim()
      ? (p.basic_auth_token.trim().startsWith('Basic ') ? p.basic_auth_token.trim() : `Basic ${p.basic_auth_token.trim()}`)
      : null
    const fromPair = buildBasicAuth(p.client_id || p.id, p.client_secret || p.secret)
    const authorization = isValidBasicCredential(rawToken) ? rawToken : fromPair
    if (!isValidBasicCredential(authorization)) throw new Error('authorization inválida')
    const pair = extractBasicClientPair(authorization)
    return {
      authorization,
      basicAuth: fromPair || authorization,
      clientId: p.client_id || p.id || pair?.clientId || '',
      clientSecret: p.client_secret || p.secret || pair?.clientSecret || '',
      client,
      platform: profileEntry.platform,
    }
  }

  // Esquema crextractor / archivo local plano: { version, id/client_id, secret/client_secret, encoded, authorization }
  const client = parseClientVersion(credentials.version, credentials.version_code || credentials.build)
  if (!client) throw new Error('versión inválida')
  const fromEncoded = typeof credentials.encoded === 'string' && credentials.encoded.trim()
    ? `Basic ${credentials.encoded.trim()}`
    : null
  const fromPair = buildBasicAuth(credentials.client_id || credentials.id, credentials.client_secret || credentials.secret)
  const candidateAuth = [credentials.authorization, fromEncoded, fromPair].find(isValidBasicCredential) || null
  if (!candidateAuth) throw new Error('authorization inválida')
  const pair = extractBasicClientPair(candidateAuth)
  return {
    authorization: candidateAuth,
    basicAuth: fromPair || candidateAuth,
    clientId: credentials.client_id || credentials.id || pair?.clientId || '',
    clientSecret: credentials.client_secret || credentials.secret || pair?.clientSecret || '',
    client,
    platform: credentials.platform === 'ANDROID' ? 'ANDROID' : 'ANDROIDTV',
  }
}

/**
 * Detecta y extrae un token `etp_rt` de navegador/AniDL (`<uuid>` o `etp_rt=<uuid>`).
 */
export function extractEtpRtToken(rawInput) {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) return null
  const cookieMatch = trimmed.match(/(?:^|;\s*)etp_rt=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:;|$)/i)
  if (cookieMatch) return cookieMatch[1]
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(trimmed)) return trimmed
  return null
}

let _lockChain = Promise.resolve()
async function withGlobalLock(fn) {
  const prev = _lockChain
  let release
  _lockChain = new Promise(r => { release = r })
  await prev
  try { return await fn() } finally { release() }
}

async function fetchCredentialsFrom(url) {
  const res = await fetchWithImpit(url, {
    headers: { Accept: 'application/json', 'User-Agent': CR_WEB_UA },
    redirect: 'follow',
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const raw = await res.text()
  if (raw.length > 64 * 1024) throw new Error('respuesta demasiado grande')
  return parseCrunchyrollCredentialsPayload(JSON.parse(raw))
}

function applyCredentials(parsed) {
  BASIC_ANON = parsed.authorization
  BASIC_AUTH = parsed.basicAuth || parsed.authorization
  if (parsed.clientId) CLIENT_ID = parsed.clientId
  if (parsed.clientSecret) CLIENT_SECRET = parsed.clientSecret
  CR_UA = buildUserAgent(parsed.client.version, parsed.client.build, parsed.platform || 'ANDROIDTV')
}

function saveCachedRemoteCredentials(parsed, source) {
  if (IS_TEST_CONTEXT) return
  try {
    writeJsonAtomic(CRED_CACHE_PATH, {
      version: `${parsed.client.version} (${parsed.client.build})`,
      client_id: parsed.clientId,
      client_secret: parsed.clientSecret,
      authorization: parsed.authorization,
      platform: parsed.platform || 'ANDROIDTV',
      source,
      savedAt: Date.now(),
    })
  } catch {}
}

async function refreshCredentials(force = false) {
  if (_credRefresh) return _credRefresh
  if (!force && _credCache.exp && Date.now() < _credCache.exp) return

  _credRefresh = (async () => {
    const remoteSources = [
      { name: 'crunchyroll-rs', url: CRUNCHYROLL_RS_ARTIFACTS },
      { name: 'crextractor-tv', url: CREDENTIALS_TV_URL },
      { name: 'crextractor-mobile', url: CREDENTIALS_MOBILE_URL },
    ]
    const errors = []

    for (const src of remoteSources) {
      try {
        const parsed = await fetchCredentialsFrom(src.url)
        applyCredentials(parsed)
        saveCachedRemoteCredentials(parsed, src.name)
        _credCache = { exp: Date.now() + CREDENTIAL_CACHE_MS, source: src.name, lastError: null }
        console.log(`[CR-Notify] Credenciales desde ${src.name} (v${parsed.client.version}, build ${parsed.client.build}).`)
        return
      } catch (err) {
        errors.push(`${src.name}: ${err.message}`)
        console.log(`[CR-Notify] Fuente ${src.name} no disponible (${err.message}); probando respaldo...`)
      }
    }

    for (const [localName, filePath] of [['local', LOCAL_CREDENTIALS_PATH], ['disk-cache', CRED_CACHE_PATH]]) {
      try {
        if (!existsSync(filePath)) continue
        const parsed = parseCrunchyrollCredentialsPayload(JSON.parse(readFileSync(filePath, 'utf-8')))
        applyCredentials(parsed)
        _credCache = {
          exp: Date.now() + CREDENTIAL_CACHE_MS,
          source: localName,
          lastError: errors.join(' | ') || null,
        }
        console.log(`[CR-Notify] Credenciales cargadas desde ${localName} (v${parsed.client.version}, build ${parsed.client.build}).`)
        return
      } catch (localErr) {
        errors.push(`${localName}: ${localErr.message}`)
      }
    }

    const combinedError = errors.join(' | ')
    _credCache.lastError = combinedError || null
    const sourceIsFallback = _credCache.source === 'fallback' || _credCache.source === 'stale'
    if (sourceIsFallback || !isValidBasicCredential(BASIC_ANON)) {
      BASIC_ANON = BASIC_ANON_FALLBACK
      BASIC_AUTH = BASIC_AUTH_FALLBACK
      CLIENT_ID = FALLBACK_CLIENT_ID
      CLIENT_SECRET = FALLBACK_CLIENT_SECRET
      CR_UA = CR_UA_FALLBACK
      _credCache = {
        exp: Date.now() + CREDENTIAL_RETRY_MS,
        source: 'fallback',
        lastError: combinedError || null,
      }
      console.log(`[CR-Notify] Usando credenciales AndroidTV integradas v3.81.0 (${combinedError || 'sin red'}).`)
    } else {
      _credCache.exp = Date.now() + CREDENTIAL_RETRY_MS
      console.log('[CR-Notify] Fuentes remotas no respondieron; se conserva la credencial activa y se reintentará pronto.')
    }
  })().finally(() => {
    _credRefresh = null
  })

  return _credRefresh
}

function loadCfg() {
  try {
    const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf-8'))
    if (cfg.targetJid && !cfg.targetJids) {
      cfg.targetJids = [cfg.targetJid]
      delete cfg.targetJid
      saveCfg(cfg)
    }
    if (!Array.isArray(cfg.targetJids)) cfg.targetJids = cfg.targetJids ? [cfg.targetJids] : []
    cfg.targetJids = [...new Set(cfg.targetJids.filter(j => typeof j === 'string' && j.trim()))]
    return cfg
  } catch { return { targetJids: [] } }
}
function saveCfg(d) { writeJsonAtomic(CFG_PATH, d) }

function loadSeen() {
  try {
    const ids = JSON.parse(readFileSync(DB_PATH, 'utf-8'))
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string' && id))] : []
  } catch { return [] }
}
function saveSeen(ids) { writeJsonAtomic(DB_PATH, [...new Set(ids)].slice(-MAX_SEEN)) }

let _cookies = ''
let _cookiesExp = 0
async function preLogin(force = false) {
  if (!force && _cookies && Date.now() < _cookiesExp) return
  await refreshCredentials()
  try {
    const res = await fetchWithImpit(CR_BASE, { headers: { 'User-Agent': CR_UA }, signal: AbortSignal.timeout(10_000) })
    const raw = res.headers.getSetCookie?.() || []
    _cookies = raw.map(c => c.split(';')[0]).join('; ')
    _cookiesExp = Date.now() + COOKIE_TTL
  } catch {}
}

/**
 * Envía una solicitud OAuth probando primero `beta-api.crunchyroll.com/auth/v1/token`
 * (sin bloqueo Cloudflare de `www.crunchyroll.com`) y luego `www.crunchyroll.com/auth/v1/token`.
 */
async function postAuthToken(formParams, { authorization, userAgent = CR_UA, extraCookies = '', timeoutMs = 15_000 } = {}) {
  const cookieHeader = [extraCookies, _cookies].filter(Boolean).join('; ')
  let lastRes = null
  let lastErr = null

  for (const endpoint of CR_AUTH_ENDPOINTS) {
    try {
      const headers = {
        'Authorization': authorization,
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': userAgent,
        'ETP-Anonymous-ID': ANON_ETP_ID,
      }
      if (cookieHeader) headers['Cookie'] = cookieHeader

      const res = await fetchWithImpit(endpoint, {
        method: 'POST',
        headers,
        body: new URLSearchParams(formParams).toString(),
        signal: AbortSignal.timeout(timeoutMs),
      })
      lastRes = res
      // Si respondió 200 o un 400/401 de OAuth JSON real (no un HTML 403 de Cloudflare), usar esta respuesta.
      const ct = String(res.headers.get('content-type') || '').toLowerCase()
      if (res.ok || ((res.status === 400 || res.status === 401) && ct.includes('json'))) {
        return res
      }
    } catch (err) {
      lastErr = err
    }
  }

  if (lastRes) return lastRes
  throw lastErr || new Error('No se pudo conectar con el servidor de autenticación de Crunchyroll')
}

let _token = null, _tokenExp = 0

async function getAnonToken() {
  if (_token && Date.now() < _tokenExp - 30_000) return _token
  await refreshCredentials()

  const buildAnonParams = () => ({
    grant_type: 'client_id',
    scope: 'offline_access',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    device_id: DEVICE_ID,
    device_name: DEVICE_NAME,
    device_type: DEVICE_TYPE,
  })

  let res = await postAuthToken(buildAnonParams(), { authorization: BASIC_ANON })

  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    const isClientInactive = (res.status === 401 || res.status === 400)
      && /client_inactive|invalid_client|invalid_grant|unauthorized/i.test(raw)

    if (isClientInactive) {
      console.log('[CR-Notify] Credencial anónima rechazada; forzando recarga de fuentes remotas...')
      _credCache.exp = 0
      _credCache.source = 'stale'
      _cookiesExp = 0
      try {
        await refreshCredentials(true)
        await preLogin(true)
        res = await postAuthToken(buildAnonParams(), { authorization: BASIC_ANON })
      } catch (refreshErr) {
        console.error('[CR-Notify] Refresh de emergencia falló:', refreshErr.message)
      }
    }

    if (!res.ok) {
      const t = await res.text().catch(() => raw)
      throw new Error(`Auth anónima HTTP ${res.status}: ${(t || raw).slice(0, 80)}`)
    }
  }

  const data = await res.json()
  _token = data.access_token
  _tokenExp = Date.now() + (data.expires_in || 3600) * 1000
  return _token
}

async function loginWithEtpRtToken(rawToken) {
  const etpRt = extractEtpRtToken(rawToken)
  if (!etpRt) throw new Error('Token etp_rt inválido (debe tener formato UUID).')
  const res = await postAuthToken(
    {
      device_id: DEVICE_ID,
      device_type: 'Firefox on Windows',
      grant_type: 'etp_rt_cookie',
    },
    {
      authorization: WEB_BASIC_AUTH,
      userAgent: CR_WEB_UA,
      extraCookies: `etp_rt=${etpRt}`,
      timeoutMs: 20_000,
    },
  )
  if (!res.ok) {
    const e = await res.json().catch(() => ({}))
    throw new Error(e.error_description || e.error || `HTTP ${res.status}`)
  }
  const data = await res.json()
  const cfg = loadCfg()
  Object.assign(cfg, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || etpRt,
    authGrantMode: 'etp_rt_cookie',
    tokenExp: Date.now() + (data.expires_in || 300) * 1000,
    accountId: data.account_id || null,
    loggedIn: true,
  })
  saveCfg(cfg)
  _token = data.access_token
  _tokenExp = cfg.tokenExp
  return data
}

async function loginWithAccount(emailOrToken, password) {
  const maybeEtpRt = !password ? extractEtpRtToken(emailOrToken) : extractEtpRtToken(`${emailOrToken} ${password}`)
  if (maybeEtpRt) return loginWithEtpRtToken(maybeEtpRt)

  await refreshCredentials()
  const res = await postAuthToken(
    {
      grant_type: 'password',
      username: emailOrToken,
      password,
      scope: 'offline_access',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      device_id: DEVICE_ID,
      device_name: DEVICE_NAME,
      device_type: DEVICE_TYPE,
    },
    { authorization: BASIC_AUTH, timeoutMs: 20_000 },
  )
  if (!res.ok) {
    const e = await res.json().catch(() => ({}))
    const reason = e.error_description || e.error || `HTTP ${res.status}`
    throw new Error(`${reason} (también puedes usar .crlogin <etp_rt> desde las cookies del navegador)`)
  }
  const data = await res.json()
  const cfg  = loadCfg()
  Object.assign(cfg, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    authGrantMode: 'refresh_token',
    tokenExp: Date.now() + (data.expires_in || 300) * 1000,
    accountId: data.account_id || null,
    loggedIn: true,
  })
  saveCfg(cfg)
  _token = data.access_token
  _tokenExp = cfg.tokenExp
  return data
}

/**
 * Si AniDL (`~/anidl/config/cr_token.yml` o `ANIDL_DIR`) tiene un `refresh_token`
 * vigente en el servidor, lo ofrece como respaldo cuando el token local caducó.
 */
function readAniDLRefreshToken() {
  const candidates = [
    process.env.ANIDL_DIR,
    process.env.ZERO_TWO_ANIDL_DIR,
    join(os.homedir(), 'anidl'),
    join(__dirname, '../anidl'),
  ].filter(Boolean)

  for (const dir of candidates) {
    const ymlPath = join(dir, 'config', 'cr_token.yml')
    try {
      if (!existsSync(ymlPath)) continue
      const content = readFileSync(ymlPath, 'utf-8')
      const match = content.match(/^\s*refresh_token\s*:\s*['"]?([A-Za-z0-9._-]+)['"]?/m)
      if (match?.[1]) return match[1].trim()
    } catch {}
  }
  return null
}

async function tryRefreshGrant(refreshToken, preferWeb = false) {
  await refreshCredentials()
  const attempts = preferWeb
    ? ['etp_rt_cookie', 'refresh_token']
    : ['refresh_token', 'etp_rt_cookie']

  let lastStatus = 0
  let lastBody = ''
  for (const mode of attempts) {
    const res = mode === 'etp_rt_cookie'
      ? await postAuthToken(
          { device_id: DEVICE_ID, device_type: 'Firefox on Windows', grant_type: 'etp_rt_cookie' },
          { authorization: WEB_BASIC_AUTH, userAgent: CR_WEB_UA, extraCookies: `etp_rt=${refreshToken}` },
        )
      : await postAuthToken(
          {
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            scope: 'offline_access',
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET,
            device_id: DEVICE_ID,
            device_name: DEVICE_NAME,
            device_type: DEVICE_TYPE,
          },
          { authorization: BASIC_AUTH },
        )

    if (res.ok) {
      const data = await res.json()
      return { ok: true, data, mode }
    }
    lastStatus = res.status
    lastBody = await res.text().catch(() => '')
  }
  return { ok: false, status: lastStatus, body: lastBody }
}

async function refreshAccountToken() {
  const cfg = loadCfg()
  const preferWeb = cfg.authGrantMode === 'etp_rt_cookie'

  const candidateTokens = [cfg.refreshToken, readAniDLRefreshToken()]
    .filter((tok, idx, arr) => typeof tok === 'string' && tok.trim() && arr.indexOf(tok) === idx)

  for (const candidate of candidateTokens) {
    let attempt = await tryRefreshGrant(candidate, preferWeb)
    if (!attempt.ok && (attempt.status === 401 || /invalid_client|client_inactive/i.test(attempt.body))) {
      await refreshCredentials(true)
      attempt = await tryRefreshGrant(candidate, preferWeb)
    }
    if (attempt.ok) {
      const { data, mode } = attempt
      cfg.accessToken = data.access_token
      cfg.refreshToken = data.refresh_token || candidate
      cfg.authGrantMode = mode
      cfg.tokenExp = Date.now() + (data.expires_in || 300) * 1000
      cfg.loggedIn = true
      saveCfg(cfg)
      _token = data.access_token
      _tokenExp = cfg.tokenExp
      console.log(`[CR-Notify] Token de cuenta renovado (${mode}).`)
      return _token
    }
  }

  // Si el refresh_token viejo ya expiró o fue revocado (400/401 invalid_grant) o
  // no existe, limpiar el estado obsoleto y pasar en silencio a modo anónimo en
  // vez de fallar en cada minuto del cron.
  delete cfg.accessToken
  delete cfg.refreshToken
  delete cfg.tokenExp
  delete cfg.authGrantMode
  cfg.loggedIn = false
  saveCfg(cfg)
  _token = null
  _tokenExp = 0
  console.log('[CR-Notify] El refresh_token guardado expiró o ya no es válido; continuando automáticamente en modo anónimo (usa .crlogin si deseas vincular otra sesión).')
  return getAnonToken()
}

async function getToken() {
  const cfg = loadCfg()
  if (cfg.loggedIn) {
    if (_token && Date.now() < _tokenExp - 30_000) return _token
    if (cfg.accessToken && cfg.tokenExp && Date.now() < cfg.tokenExp - 30_000) { _token = cfg.accessToken; _tokenExp = cfg.tokenExp; return _token }
    return refreshAccountToken()
  }
  return getAnonToken()
}

async function crFetch(path, params = {}, base = CR_BETA, timeoutMs = 20_000) {
  const url = new URL(`${base}${path}`)
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken()
    const headers = { 'Authorization': `Bearer ${token}`, 'User-Agent': CR_UA, 'Accept': 'application/json' }
    if (_cookies) headers['Cookie'] = _cookies
    const res = await fetchWithImpit(url.toString(), {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.ok) return res.json()
    if (res.status === 401 && attempt === 0) {
      _token = null; _tokenExp = 0
      _cookiesExp = 0
      const cfg = loadCfg()
      if (cfg.loggedIn) { delete cfg.accessToken; delete cfg.tokenExp; saveCfg(cfg) }
      continue
    }
    const detail = (await res.text().catch(() => '')).slice(0, 120)
    throw new Error(`CR API HTTP ${res.status} → ${path}${detail ? `: ${detail}` : ''}`)
  }
  throw new Error(`CR API no pudo renovar el token → ${path}`)
}

function extractImage(images = {}) {
  const candidates = Object.values(images)
    .flat(Infinity)
    .filter(Boolean)
    .map(item => {
      if (typeof item === 'string') return { source: item, width: 0, height: 0 }
      if (typeof item !== 'object') return null
      return {
        source: item.source || item.url || '',
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
      }
    })
    .filter(item => item?.source)

  return candidates
    .sort((a, b) => (b.width * b.height || b.width) - (a.width * a.height || a.width))[0]?.source || ''
}

function normalizeEpisode(p) {
  const meta    = p.episode_metadata || {}
  const airRaw  = p.premium_available_date || p.availability_starts || p.episode_air_date || ''
  const airTime = airRaw ? new Date(airRaw).getTime() : 0
  const epNum   = p.episode_number ?? meta.episode_number ?? null
  const epId    = p.id || ''
  const slug    = p.slug_title || meta.slug_title || ''
  const seriesId = meta.series_id || p.series_id || ''
  const seasonId = meta.season_id || p.season_id || ''
  const seasonNumber = meta.season_display_number ?? meta.season_number ?? p.season_display_number ?? p.season_number ?? ''

  let locale = p.audio_locale || meta.audio_locale || ''
  if (!locale && Array.isArray(meta.audio_locales) && meta.audio_locales.length) {
    locale = meta.audio_locales[0]
  }

  let seriesName = p.series_title || meta.series_title || ''
  if (!seriesName.trim()) seriesName = p.title || 'Anime Desconocido'

  return {
    id: epId,
    series: seriesName.trim(),
    seriesId,
    seasonId,
    seasonNumber,
    seasonTitle: p.season_title || meta.season_title || '',
    epTitle: p.title || '',
    epNum: epNum !== null ? epNum : 'Especial',
    link: `https://www.crunchyroll.com/watch/${epId}${slug ? `/${slug}` : ''}`,
    audioLocale: locale,
    subtitleLocales: meta.subtitle_locales || p.subtitle_locales || [],
    description: p.description || '',
    image: extractImage(p.images),
    airTime
  }
}

function stripCdata(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim()
}

function parseRssItems(xml) {
  const items = []
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  let m
  while ((m = re.exec(xml)) !== null) {
    const block = m[1]
    const tag = (name) => {
      const r = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i')
      const mm = block.match(r)
      return mm ? stripCdata(mm[1]) : ''
    }
    const title   = tag('title')
    const link    = tag('link') || (block.match(/<link\b[^>]*href="([^"]+)"/i)?.[1] || '')
    const pubDate = tag('pubDate')
    const guid    = tag('guid')

    const idMatch = link.match(/\/watch\/([^\/\s?#]+)/)
    const id = idMatch ? idMatch[1] : (guid || '')

    const epMatch = title.match(/(?:^|\s)(?:Episode|Ep\.?|E)\s*(\d+)(?:\s|$)/i)
    const epNum = epMatch ? Number(epMatch[1]) : null

    const series = title
      .replace(/\s*(?:Episode|Ep\.?|E)\s*\d+.*$/i, '')
      .trim() || title

    let image = ''
    const thumbMatch = block.match(/<media:thumbnail\b[^>]*url="([^"]+)"/i)
    if (thumbMatch) image = thumbMatch[1]
    if (!image) {
      const encMatch = block.match(/<enclosure\b[^>]*url="([^"]+)"[^>]*type="image\/[^"]*"/i)
      if (encMatch) image = encMatch[1]
    }

    items.push({
      id,
      series,
      epTitle: '',
      epNum: epNum !== null ? epNum : 'Especial',
      link,
      audioLocale: 'ja-JP',
      image,
      airTime: pubDate ? (new Date(pubDate).getTime() || 0) : 0,
    })
  }
  return items.filter(i => i.id && i.series && i.link)
}

async function fetchRssEpisodes() {
  const res = await fetchWithImpit(CR_RSS, {
    headers: { Accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.5', 'User-Agent': CR_UA },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`RSS HTTP ${res.status}`)
  const xml = await res.text()
  if (xml.length > 2 * 1024 * 1024) throw new Error('RSS demasiado grande')
  return parseRssItems(xml)
}

const LOCALE_DISPLAY = {
  'ja-JP':['Japonés','🇯🇵'],'en-US':['Inglés','🇺🇸'],'es-419':['Español Latino','🇲🇽'],'es-LA':['Español Latino','🇲🇽'],
  'es-ES':['Español España','🇪🇸'],'pt-BR':['Portugués BR','🇧🇷'],'pt-PT':['Portugués Portugal','🇵🇹'],
  'fr-FR':['Francés','🇫🇷'],'de-DE':['Alemán','🇩🇪'],'it-IT':['Italiano','🇮🇹'],'ru-RU':['Ruso','🇷🇺'],
  'ar-SA':['Árabe','🇸🇦'],'id-ID':['Indonesio','🇮🇩'],'ms-MY':['Malayo','🇲🇾'],'th-TH':['Tailandés','🇹🇭'],
  'vi-VN':['Vietnamita','🇻🇳'],'zh-HK':['Cantonés','🇭🇰'],'zh-TW':['Chino tradicional','🇹🇼'],
  'zh-CN':['Chino simplificado','🇨🇳'],'ko-KR':['Coreano','🇰🇷'],'hi-IN':['Hindi','🇮🇳'],
}
const ROMAJI_SERIES_TITLES = {
  GT00385792: 'Jyu-Oh Mujin Dandivine',
}
const ALLOWED_LOCALES = new Set(['ja-JP','es-419','es-LA','es-ES'])

function formatCaption(ep) {
  const englishTitle = ep.series || 'Anime Desconocido'
  const romajiTitle = ROMAJI_SERIES_TITLES[ep.seriesId] || englishTitle
  const [audioName, audioFlag] = LOCALE_DISPLAY[ep.audioLocale] || [ep.audioLocale || 'Desconocido', '🌐']
  const episodeLine = `🎬 Episodio ${ep.epNum}${ep.epTitle ? ` - ${ep.epTitle}` : ''}`
  const season = ep.seasonNumber || ep.seasonTitle || 'No disponible'
  const subtitles = [...new Set((ep.subtitleLocales || []).map(locale => {
    const [name, flag] = LOCALE_DISPLAY[locale] || [locale, '🌐']
    return `${name} ${flag}`
  }))]
  const subtitleLine = subtitles.length ? subtitles.join(', ') : 'No disponible'
  const description = ep.description ? `\n\n💬 ${ep.description}` : ''

  return (
    `🆕 New Episode\n\n` +
    `📺 ${romajiTitle}\n` +
    `📺 ${englishTitle}\n\n` +
    `📂 Temporada: ${season}\n` +
    `${episodeLine}\n\n` +
    `*📂 Serie_ID:* \`${ep.seriesId || 'No disponible'}\`\n` +
    `*📂 Season_ID:* \`${ep.seasonId || 'No disponible'}\`\n` +
    `*📂 Episode_ID:* \`${ep.id || 'No disponible'}\`\n\n` +
    `*🔮 Audio:* ${audioName} ${audioFlag}\n` +
    `*📄 Subtítulos:*\n> ${subtitleLine}` +
    `${description}\n\n` +
    `📰 ${ep.link}`
  )
}

function getPageCount() {
  const pages = Number(process.env.CR_PAGES ?? 1)
  return Number.isFinite(pages) && pages > 0 ? Math.floor(pages) : 1
}

async function fetchBrowseEpisodes(pageCount = getPageCount()) {
  const pageSize = 100
  const requests = Array.from({ length: pageCount }, (_, i) =>
    crFetch('/content/v2/discover/browse', {
      count: String(pageSize),
      start: String(i * pageSize),
      sort_by: 'newly_added',
      type: 'episode',
      locale: 'es-419',
    }, CR_BETA, BROWSE_TIMEOUT_MS)
  )

  const results = await Promise.allSettled(requests)
  const allRows = []
  results.forEach((r, idx) => {
    if (r.status === 'fulfilled') {
      const rows = Array.isArray(r.value?.data) ? r.value.data
                 : Array.isArray(r.value?.items) ? r.value.items
                 : []
      allRows.push(...rows)
    } else {
      if (idx === 0) throw r.reason
      console.warn(`[CR-Notify] Página ${idx} de browse falló: ${r.reason?.message || r.reason}`)
    }
  })

  return [...new Map(allRows.map(normalizeEpisode)
    .filter(i => {
      if (!i.id || !i.series) return false
      if (!ALLOWED_LOCALES.has(i.audioLocale)) {
        console.warn('[CR-Notify] Descartado por locale:', i.id, i.series, i.audioLocale || '(vacío)')
        return false
      }
      return true
    })
    .map(i => [i.id, i])).values()]
}

async function fetchNewEpisodes() {
  let valid
  try {
    valid = await fetchBrowseEpisodes()
  } catch (err) {
    console.log(`[CR-Notify] API browse no disponible (${err.message}). Usando respaldo RSS...`)
    try {
      valid = await fetchRssEpisodes()
      console.log(`[CR-Notify] RSS devolvió ${valid.length} ítem(s).`)
    } catch (rssErr) {
      console.error(`[CR-Notify] API browse y RSS fallaron: ${rssErr.message}`)
      return []
    }
  }

  if (!valid.length) return []

  const seen = loadSeen()

  if (seen.length === 0) {
    saveSeen(valid.map(i => i.id))
    console.log(`[CR-Notify] Caché sembrado con ${valid.length} IDs.`)
    return []
  }

  return valid.filter(i => !seen.includes(i.id))
}

function markSeen(id) {
  const seen = loadSeen()
  if (!seen.includes(id)) saveSeen([...seen, id])
}

async function getLatestEpisodes(limit = 10) {
  const episodes = await fetchBrowseEpisodes()
  return episodes.slice(0, limit)
}

const ES_ERROR_CONEXION_CR = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required|connection lost|websocket.*closed|not connected/i
const CR_SEND_RETRIES_MS = [0, 8_000, 20_000]

function socketSirve(sock) {
  if (!sock || typeof sock.sendMessage !== 'function') return false
  const ws = sock.ws
  if (ws) {
    if (typeof ws.isOpen === 'boolean') return ws.isOpen
    if (typeof ws.readyState === 'number') return ws.readyState === 1
  }
  return true
}

function getConn(preferred = null) {
  for (const candidate of [global.conn, global.crConn, preferred, storedConn]) {
    if (socketSirve(candidate)) return candidate
  }
  return null
}

async function enviarMensajeCR(preferredConn, jid, content, opts = {}) {
  let lastError = null
  for (let i = 0; i < CR_SEND_RETRIES_MS.length; i++) {
    if (i > 0) await delay(CR_SEND_RETRIES_MS[i])
    const live = getConn(preferredConn)
    if (!live) {
      lastError = new Error('Connection Closed')
      continue
    }
    try {
      return await live.sendMessage(jid, content, opts)
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      if (!ES_ERROR_CONEXION_CR.test(lastError.message)) throw lastError
    }
  }
  throw lastError || new Error('Connection Closed')
}

async function sendItem(conn, jid, ep, quoted = null, preCaption = null) {
  const caption = preCaption || formatCaption(ep)
  const opts    = quoted ? { quoted } : {}
  if (ep.image) {
    try {
      await enviarMensajeCR(conn, jid, { image: { url: ep.image }, caption }, opts)
      return
    } catch (err) {
      if (ES_ERROR_CONEXION_CR.test(err?.message || '')) throw err
      await delay(500)
    }
  }
  await enviarMensajeCR(conn, jid, { text: caption }, opts)
}

let cronTimer = null
let healthTimer = null
let storedConn = null
let cronRunning = false

function stopCron() {
  if (cronTimer) { clearInterval(cronTimer); cronTimer = null }
}

function startHealthCheck() {
  if (healthTimer) return
  healthTimer = setInterval(async () => {
    try {
      await crFetch('/content/v2/discover/browse', { count: '1', type: 'episode', locale: 'es-419' }, CR_BETA, BROWSE_TIMEOUT_MS)
    } catch (err) {
      console.log(`[CR-Notify] Health-check detectó sesión caducada (${err.message}). Renovando credenciales...`)
      _credCache.exp = 0
      _cookiesExp = 0
      try {
        await refreshCredentials(true)
        await preLogin(true)
      } catch (e) {
        console.error('[CR-Notify] Refresh en health-check falló:', e.message)
      }
    }
  }, HEALTH_INTERVAL_MS)
  healthTimer.unref?.()
}
function stopHealthCheck() {
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null }
}

function startCron(conn) {
  if (conn) {
    storedConn = conn
    global.crConn = conn
  }
  stopCron()

  const cfg = loadCfg()
  if (cfg.cronDisabled) {
    console.log('[CR-Notify] Cron deshabilitado por configuración (usa .crstart para reactivar).')
    return
  }

  const rawMinutes = process.env.CR_MINUTES || cfg.minutes || 1
  const parsedMinutes = Number(rawMinutes)
  const minutes = Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? Math.max(1, Math.floor(parsedMinutes)) : 1

  cronTimer = setInterval(async () => {
    if (cronRunning) return
    const activeConn = getConn()
    if (!activeConn) return
    const jids = loadCfg().targetJids || []
    if (!jids.length) return

    cronRunning = true
    try {
      await withGlobalLock(async () => {
        const t0 = Date.now()
        const items = await fetchNewEpisodes()
        if (!items.length) return

        for (const ep of items) {
          const caption = formatCaption(ep)
          let algunExito = false
          for (const jid of jids) {
            try {
              await sendItem(activeConn, jid, ep, null, caption)
              algunExito = true
              if (SEND_JID_DELAY_MS > 0) await delay(SEND_JID_DELAY_MS)
            } catch (err) {
              console.error(`[CR-Notify] Error enviando a ${jid}: ${err.message}`)
            }
          }
          if (algunExito) markSeen(ep.id)
          if (SEND_DELAY_MS > 0) await delay(SEND_DELAY_MS)
        }
        console.log(`[CR-Notify] ${items.length} ep(s) → ${jids.length} grupo(s) en ${((Date.now() - t0) / 1000).toFixed(1)}s`)
      })
    } catch (err) {
      console.error('[CR-Notify] Cron:', err.message)
    } finally {
      cronRunning = false
    }
  }, minutes * 60_000)
  cronTimer.unref?.()

  const jids = cfg.targetJids || []
  console.log(`[CR-Notify] Cron activo → cada ${minutes} min | ${jids.length} grupo(s) configurado(s)`)
}

let handler = async (m, { conn, command, args, isOwner, isAdmin }) => {
  if (conn) {
    storedConn = conn
    global.crConn = conn
  }
  if (!cronTimer) {
    const cfg0 = loadCfg()
    if (!cfg0.cronDisabled) startCron(conn)
  }
  const canManageGroup = isOwner || isAdmin

  if (command === 'crlogin') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    if (m.isGroup) {
      return conn.sendMessage(m.chat, { text: '⛔ Por seguridad, usa *.crlogin* solo por privado.' }, { quoted: m })
    }
    const firstArg = args[0] || ''
    const restArgs = args.slice(1).join(' ')
    const etpRtCandidate = extractEtpRtToken(args.join(' '))
    if (!etpRtCandidate && (!firstArg || !restArgs)) {
      return conn.sendMessage(m.chat, {
        text: '💡 Uso:\n• *.crlogin <etp_rt>* _(cookie `etp_rt` del navegador, recomendado)_\n• *.crlogin email contraseña*',
      }, { quoted: m })
    }
    await conn.sendMessage(m.chat, { text: '🔐 Conectando con Crunchyroll...' }, { quoted: m })
    try {
      await loginWithAccount(etpRtCandidate || firstArg, etpRtCandidate ? '' : restArgs)
      const cfg = loadCfg()
      cfg.cronDisabled = false
      saveCfg(cfg)
      startCron(conn)
      return conn.sendMessage(m.chat, {
        text: `✅ *Login exitoso*\n👤 Cuenta real activa (${cfg.authGrantMode === 'etp_rt_cookie' ? 'token etp_rt' : 'credenciales'})\n🎯 Grupos: ${cfg.targetJids.length}\n🔄 Monitor cada ${process.env.CR_MINUTES || cfg.minutes || 1} min\n🔁 Refresh automático habilitado`,
      }, { quoted: m })
    } catch (e) { return conn.sendMessage(m.chat, { text: `❌ *Auth fallida*\n${e.message}` }, { quoted: m }) }
  }

  if (command === 'crlogout') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    delete cfg.accessToken; delete cfg.refreshToken; delete cfg.tokenExp
    delete cfg.accountId; delete cfg.loggedIn; delete cfg.authGrantMode
    saveCfg(cfg)
    _token = null; _tokenExp = 0
    return conn.sendMessage(m.chat, {
      text: `🔒 Sesión cerrada. Grupos conservados (${cfg.targetJids.length}).\nEl cron continúa en modo anónimo.`,
    }, { quoted: m })
  }

  if (command === 'crset') {
    if (!canManageGroup) return conn.sendMessage(m.chat, { text: '⛔ Solo administradores del grupo o el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    if (cfg.targetJids.includes(m.chat)) {
      return conn.sendMessage(m.chat, { text: `ℹ️ Este chat ya está en la lista.\n📋 Grupos: *${cfg.targetJids.length}*` }, { quoted: m })
    }
    cfg.targetJids.push(m.chat)
    saveCfg(cfg)
    return conn.sendMessage(m.chat, {
      text: `✅ *Grupo añadido al notificador*\n\`${m.chat}\`\n\n📋 Total grupos: *${cfg.targetJids.length}*`,
    }, { quoted: m })
  }

  if (command === 'crrem') {
    if (!canManageGroup) return conn.sendMessage(m.chat, { text: '⛔ Solo administradores del grupo o el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    const before = cfg.targetJids.length
    cfg.targetJids = cfg.targetJids.filter(j => j !== m.chat)
    saveCfg(cfg)
    return conn.sendMessage(m.chat, {
      text: before !== cfg.targetJids.length
        ? `🗑️ *Grupo eliminado del notificador*\n\`${m.chat}\`\n📋 Quedan: *${cfg.targetJids.length}*`
        : `⚠️ Este chat no estaba en la lista.`,
    }, { quoted: m })
  }

  if (command === 'crstatus') {
    const cfg  = loadCfg()
    const mins = process.env.CR_MINUTES || cfg.minutes || 1
    const seen = loadSeen()
    const exp  = cfg.tokenExp ? new Date(cfg.tokenExp).toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' }) : '—'
    const gruposList = cfg.targetJids.length
      ? cfg.targetJids.map((j, i) => `  ${i + 1}. \`${j}\``).join('\n')
      : '  _Ninguno — usa .crset_'
    const authRotated = _credCache.source !== 'fallback' ? `✅ ${_credCache.source}` : '✅ v3.81.0 integrada'
    return conn.sendMessage(m.chat, {
      text: `📊 *CR-Notify Status*\n\n` +
            `🔑 Modo: *${cfg.loggedIn ? '👤 Cuenta real ✅' : '👻 Anónimo'}*\n` +
            `⏳ Token expira: *${exp}*\n` +
            `🔁 Refresh token: *${cfg.refreshToken ? 'Sí ✅' : 'No ❌'}*\n` +
            `⏱ Cron: cada *${mins} min*\n` +
            `🔄 Cron activo: *${cronTimer ? 'Sí ✅' : (cfg.cronDisabled ? 'Detenido ⏸️' : 'No ❌')}*\n` +
            `💾 IDs caché: *${seen.length}*\n` +
            `🔐 Basic Auth (login): *${authRotated}*\n` +
            `🔐 Credenciales anón.: *${_credCache.source}* (exp ${_credCache.exp ? new Date(_credCache.exp).toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' }) : '—'})*\n` +
            `⚡ Delays: JID ${SEND_JID_DELAY_MS}ms / Ep ${SEND_DELAY_MS}ms\n` +
            `⚠️ Último aviso fuente: *${_credCache.lastError || 'Ninguno'}*\n\n` +
            `🎯 *Grupos configurados (${cfg.targetJids.length}):*\n${gruposList}`,
    }, { quoted: m })
  }

  if (command === 'crstop') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    cfg.cronDisabled = true
    saveCfg(cfg)
    stopCron()
    stopHealthCheck()
    return conn.sendMessage(m.chat, { text: '🛑 Cron detenido (persistente). Usa *.crstart* para reanudar.' }, { quoted: m })
  }

  if (command === 'crstart') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    cfg.cronDisabled = false
    saveCfg(cfg)
    startHealthCheck()
    startCron(conn)
    return conn.sendMessage(m.chat, { text: '▶️ Cron reiniciado.' }, { quoted: m })
  }

  if (command === 'crlist') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    await conn.sendMessage(m.chat, { text: '🔍 Obteniendo los 10 lanzamientos más recientes...' }, { quoted: m })
    try {
      await withGlobalLock(async () => {
        const episodes = await getLatestEpisodes(10)
        if (!episodes.length) {
          await conn.sendMessage(m.chat, { text: '📭 No se encontraron episodios recientes.' }, { quoted: m })
          return
        }
        for (const ep of episodes) {
          const caption = formatCaption(ep)
          await sendItem(conn, m.chat, ep, m, caption)
          if (SEND_DELAY_MS > 0) await delay(SEND_DELAY_MS)
        }
      })
    } catch (err) {
      await conn.sendMessage(m.chat, { text: `❌ Error: ${err.message}` }, { quoted: m })
    }
    return
  }

  if (command === 'crnotify') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })

    const rawLimit = args[0]
    let limit = 1
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit)
      if (!Number.isFinite(parsed) || parsed < 1 || !Number.isInteger(parsed)) {
        return conn.sendMessage(m.chat, { text: '💡 Uso: *.crnotify <número>* (1-50)\nEj: *.crnotify 4*' }, { quoted: m })
      }
      limit = Math.min(50, parsed)
    }

    const cfg  = loadCfg()
    const jids = cfg.targetJids.length ? cfg.targetJids : [m.chat]
    await conn.sendMessage(m.chat, { text: `🔍 Enviando los ${limit} estreno(s) más reciente(s) a ${jids.length} grupo(s)...` }, { quoted: m })
    try {
      await withGlobalLock(async () => {
        const t0 = Date.now()
        const episodes = await getLatestEpisodes(limit)
        if (!episodes.length) {
          await conn.sendMessage(m.chat, { text: '📭 No se encontraron episodios.' }, { quoted: m })
          return
        }
        for (const ep of episodes) {
          const caption = formatCaption(ep)
          for (const jid of jids) {
            try {
              await sendItem(conn, jid, ep, null, caption)
              if (SEND_JID_DELAY_MS > 0) await delay(SEND_JID_DELAY_MS)
            } catch (err) {
              console.error(`[CR-Notify] Error enviando a ${jid}: ${err.message}`)
            }
          }
          if (SEND_DELAY_MS > 0) await delay(SEND_DELAY_MS)
        }
        await conn.sendMessage(m.chat, { text: `✅ Enviados ${episodes.length} ep(s) en ${((Date.now() - t0) / 1000).toFixed(1)}s` }, { quoted: m })
      })
    } catch (err) {
      await conn.sendMessage(m.chat, { text: `❌ Error: ${err.message}` }, { quoted: m })
    }
    return
  }

  if (command === 'crdiag') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    await conn.sendMessage(m.chat, { text: '🩺 Diagnosticando credenciales...' }, { quoted: m })
    const lines = []
    try {
      await refreshCredentials(true)
      lines.push(`📡 Fuente activa: *${_credCache.source}*`)
      lines.push(`🕒 Expira: *${_credCache.exp ? new Date(_credCache.exp).toLocaleString('es-MX') : '—'}*`)
      if (_credCache.lastError) lines.push(`⚠️ Último aviso de fuente: _${_credCache.lastError}_`)
      lines.push(`🔑 Basic Anon (primeros 20): \`${BASIC_ANON.slice(0, 20)}...\``)
      lines.push(`🔐 Basic Auth (login): *${_credCache.source === 'fallback' ? 'integrada v3.81.0 ✅' : 'rotada ✅'}*`)
      lines.push(`👤 User-Agent: \`${CR_UA.slice(0, 44)}...\``)
      lines.push(`🆔 Device ID: \`${DEVICE_ID}\``)
      lines.push(`🆔 ETP-Anon ID: \`${ANON_ETP_ID.slice(0, 8)}...\``)
      lines.push(`🍪 Cookies: ${_cookies ? '✅' : '❌'} (TTL ${_cookiesExp ? new Date(_cookiesExp).toLocaleTimeString('es-MX') : '—'})`)
      lines.push(`⚡ Delays: JID ${SEND_JID_DELAY_MS}ms / Ep ${SEND_DELAY_MS}ms / Browse ${BROWSE_TIMEOUT_MS}ms`)
      try {
        const token = await getAnonToken()
        lines.push(`✅ Auth anónima: *OK* (token: \`${token.slice(0, 15)}...\`)`)
      } catch (authErr) {
        lines.push(`❌ Auth anónima: *FALLÓ* → ${authErr.message}`)
      }
      try {
        const rssItems = await fetchRssEpisodes()
        lines.push(`📰 RSS test: *OK* (${rssItems.length} ítems)`)
      } catch (rssErr) {
        lines.push(`📰 RSS test: *FALLÓ* → ${rssErr.message}`)
      }
    } catch (e) {
      lines.push(`❌ Error general: ${e.message}`)
    }
    return conn.sendMessage(m.chat, { text: `🩺 *CR-Notify Diagnóstico*\n\n${lines.join('\n')}` }, { quoted: m })
  }
}

handler.help    = ['crlogin <etp_rt|email pass>', 'crlogout', 'crset', 'crrem', 'crstatus', 'crlist', 'crnotify', 'crstop', 'crstart', 'crdiag']
handler.tags    = ['anime']
handler.command = /^(crlogin|crlogout|crset|crrem|crstatus|crlist|crnotify|crstop|crstart|crdiag)$/i

if (!IS_TEST_CONTEXT) {
  ;(async () => {
    const cfg = loadCfg()
    if (cfg.loggedIn && cfg.accessToken) {
      _token    = cfg.accessToken
      _tokenExp = cfg.tokenExp || 0
    }
    if (!cfg.cronDisabled) startCron(null)
    startHealthCheck()
    console.log(`[CR-Notify] Auto-inicio | Grupos: ${cfg.targetJids.length} | Modo: ${cfg.loggedIn ? 'Cuenta' : 'Anónimo'} | Cron: ${cfg.cronDisabled ? 'OFF' : 'ON'}`)
    console.log(`[CR-Notify] Delays → JID: ${SEND_JID_DELAY_MS}ms | Ep: ${SEND_DELAY_MS}ms | Browse: ${BROWSE_TIMEOUT_MS}ms`)
  })()
}

export { formatCaption, normalizeEpisode }
export default handler

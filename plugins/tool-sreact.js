import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AssociationType,
  areJidsSameUser,
  generateMessageIDV2,
  jidNormalizedUser,
  normalizeMessageContent,
  prepareWAMessageMedia,
  proto,
} from 'baileys';
import {
  cleanJid,
  getLidForJid,
  isGroupJid,
  isLidJid,
  resolveAnyJid,
  resolveJidToPhone,
} from '../src/funcion/lid-resolver.js';
import { DATA_DIR } from '../src/funcion/paths.js';
import {
  createSticker,
  isAnimatedWebp,
  isValidWebp,
  toBuffer,
} from '../src/libraries/sticker.js';

const SREACT_FILE = path.join(DATA_DIR, 'sreact.json');
const SREACT_BLOBS_DIR = path.join(DATA_DIR, 'sreact-blobs');
const MAX_STICKERS_PER_USER = 30;
const MAX_STICKER_BYTES = 1024 * 1024;
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const MAX_ALIAS_LENGTH = 32;
const DEFAULT_REPEATS = 3;
const MIN_REPEATS = 1;
const MAX_REPEATS = 5;
const REACT_DELAY_MS = 300;
const AUTO_REACT_COOLDOWN_MS = 2500;
const MAX_REACTION_AGE_MS = 60_000;
const UPLOAD_CACHE_TTL_MS = 20 * 60 * 1000;
const MAX_UPLOAD_CACHE_ENTRIES = 60;
const PROCESSED_REACTION_TTL_MS = 30_000;
const MAX_PROCESSED_REACTIONS = 500;
const STICKER_ANNOTATION_TYPE = AssociationType?.STICKER_ANNOTATION ?? 11;
const REACTION_LISTENER_SYM = Symbol.for('rikka.sreact.reactionListener');

const RESERVED_SUBCOMMANDS = new Set([
  'on',
  'enable',
  'activar',
  'off',
  'disable',
  'desactivar',
  'toggle',
  'save',
  'add',
  'set',
  'guardar',
  'list',
  'lista',
  'ls',
  'info',
  'del',
  'delete',
  'remove',
  'rm',
  'borrar',
  'clear',
  'reset',
  'vaciar',
  'rename',
  'mv',
  'renombrar',
  'get',
  'send',
  'ver',
  'count',
  'repeats',
  'rafaga',
  'veces',
  'help',
  'ayuda',
]);

const BAILEYS_ID_PREFIXES = [
  'NJX-',
  'Lyru-',
  'META-',
  'EvoGlobalBot-',
  'FizzxyTheGreat-',
  'BAE5',
  '3EB0',
  'B24E',
  '8SCO',
  'SUKI',
  'MYSTIC-',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let storeCache = null;
let saveChain = Promise.resolve();
let saveTimer = null;

const blobMemoryCache = new Map();
const uploadedMediaCache = new Map();
const processedReactions = new Map();
const botSentReactionIds = new Map();
const userAutoReactCooldown = new Map();
const inFlightAutoReactUsers = new Set();

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function blobPath(hash) {
  return path.join(SREACT_BLOBS_DIR, `${hash}.webp`);
}

function pruneTtlMap(map, ttlMs, maxSize) {
  const now = Date.now();
  for (const [key, ts] of map) {
    const stamp = typeof ts === 'number' ? ts : ts?.createdAt || 0;
    if (now - stamp > ttlMs) map.delete(key);
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function normalizeStickerAlias(raw) {
  const display = String(raw ?? '').normalize('NFC').trim();
  if (!display) return { key: '', label: '' };
  const stripped = display.toLowerCase().replace(/(?:\uFE0E|\uFE0F)/g, '');
  return {
    key: stripped || display.toLowerCase(),
    label: display,
  };
}

function clampRepeats(value, fallback = DEFAULT_REPEATS) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_REPEATS, Math.max(MIN_REPEATS, num));
}

function isBaileysMessageId(id) {
  const value = String(id || '');
  if (!value) return false;
  if (botSentReactionIds.has(value)) return true;
  if (/^(?:SUKI|MYSTIC)[A-F0-9]+$/.test(value)) return true;
  return BAILEYS_ID_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function extractTimestampMs(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (raw && typeof raw === 'object') {
    const num = typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw.low ?? 0);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return num > 1e12 ? num : num * 1000;
  }
  const parsed = Number(raw || 0);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed > 1e12 ? parsed : parsed * 1000;
}

function normalizeUserRecord(record) {
  const base = record && typeof record === 'object' ? record : {};
  const rawStickers = base.stickers && typeof base.stickers === 'object' ? base.stickers : {};
  const normalizedStickers = {};
  let mutated = false;

  for (const [rawKey, entry] of Object.entries(rawStickers)) {
    const { key, label } = normalizeStickerAlias(rawKey);
    if (!key) {
      mutated = true;
      continue;
    }

    if (typeof entry === 'string' && entry.length > 0) {
      try {
        const buf = Buffer.from(entry, 'base64');
        if (buf.length > 0) {
          const hash = sha256Hex(buf);
          fs.mkdirSync(SREACT_BLOBS_DIR, { recursive: true });
          const target = blobPath(hash);
          if (!fs.existsSync(target)) fs.writeFileSync(target, buf);
          normalizedStickers[key] = {
            hash,
            label: label || key,
            animated: isAnimatedWebp(buf),
            updatedAt: Date.now(),
          };
          mutated = true;
        }
      } catch {
        mutated = true;
      }
      continue;
    }

    if (entry && typeof entry === 'object' && typeof entry.base64 === 'string' && entry.base64.length > 0) {
      try {
        const buf = Buffer.from(entry.base64, 'base64');
        if (buf.length > 0) {
          const hash = sha256Hex(buf);
          fs.mkdirSync(SREACT_BLOBS_DIR, { recursive: true });
          const target = blobPath(hash);
          if (!fs.existsSync(target)) fs.writeFileSync(target, buf);
          normalizedStickers[key] = {
            hash,
            label: String(entry.label || label || key),
            animated: isAnimatedWebp(buf),
            updatedAt: Number(entry.updatedAt || entry.createdAt) || Date.now(),
          };
          mutated = true;
        }
      } catch {
        mutated = true;
      }
      continue;
    }

    if (entry && typeof entry === 'object' && typeof entry.hash === 'string' && /^[a-f0-9]{64}$/.test(entry.hash)) {
      const normalizedEntry = {
        hash: entry.hash,
        label: String(entry.label || label || key),
        animated: Boolean(entry.animated),
        updatedAt: Number(entry.updatedAt) || Date.now(),
      };
      normalizedStickers[key] = normalizedEntry;
      if (rawKey !== key) mutated = true;
      continue;
    }

    mutated = true;
  }

  const autoReact = typeof base.autoReact === 'boolean' ? base.autoReact : false;
  const repeats = clampRepeats(base.repeats, DEFAULT_REPEATS);
  if (base.autoReact !== autoReact || base.repeats !== repeats) mutated = true;

  return {
    record: {
      autoReact,
      repeats,
      stickers: normalizedStickers,
    },
    mutated,
  };
}

function loadStore() {
  if (storeCache) return storeCache;
  let rawUsers = {};
  let needsSave = false;

  try {
    if (fs.existsSync(SREACT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SREACT_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object') {
        rawUsers = parsed.users;
      }
    }
  } catch (e) {
    console.error('[sreact] No se pudo leer sreact.json:', e?.message || e);
  }

  const users = {};
  for (const [rawUid, rawRecord] of Object.entries(rawUsers)) {
    const cleanUid = String(rawUid || '').split('@')[0].replace(/:\d+$/, '').trim();
    if (!cleanUid) {
      needsSave = true;
      continue;
    }
    const { record, mutated } = normalizeUserRecord(rawRecord);
    if (mutated || cleanUid !== rawUid) needsSave = true;
    if (users[cleanUid]) {
      users[cleanUid].autoReact = users[cleanUid].autoReact || record.autoReact;
      users[cleanUid].stickers = { ...record.stickers, ...users[cleanUid].stickers };
      needsSave = true;
    } else {
      users[cleanUid] = record;
    }
  }

  storeCache = { users };
  if (needsSave) void scheduleSave(false);
  return storeCache;
}

function persistStoreNow() {
  if (!storeCache) return Promise.resolve();
  const snapshot = JSON.stringify(storeCache, null, 2);
  saveChain = saveChain
    .catch(() => {})
    .then(async () => {
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
      const tmpFile = `${SREACT_FILE}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmpFile, snapshot, 'utf8');
      await fs.promises.rename(tmpFile, SREACT_FILE);
    })
    .catch((e) => {
      console.error('[sreact] No se pudo guardar sreact.json:', e?.message || e);
    });
  return saveChain;
}

function scheduleSave(immediate = false) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (immediate) return persistStoreNow();
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void persistStoreNow();
  }, 150);
  saveTimer.unref?.();
  return Promise.resolve();
}

function isHashReferenced(store, hash) {
  if (!hash || !store?.users) return false;
  for (const user of Object.values(store.users)) {
    const stickers = user?.stickers;
    if (!stickers) continue;
    for (const item of Object.values(stickers)) {
      if (item?.hash === hash) return true;
    }
  }
  return false;
}

async function cleanupUnreferencedHashes(hashes) {
  const store = loadStore();
  for (const hash of new Set(hashes)) {
    if (!hash || isHashReferenced(store, hash)) continue;
    blobMemoryCache.delete(hash);
    for (const cacheKey of uploadedMediaCache.keys()) {
      if (cacheKey.endsWith(`:${hash}`)) uploadedMediaCache.delete(cacheKey);
    }
    await fs.promises.unlink(blobPath(hash)).catch(() => {});
  }
}

async function writeStickerBlob(buffer) {
  const hash = sha256Hex(buffer);
  await fs.promises.mkdir(SREACT_BLOBS_DIR, { recursive: true });
  const target = blobPath(hash);
  if (!fs.existsSync(target)) {
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, buffer);
    await fs.promises.rename(tmp, target);
  }
  pruneTtlMap(blobMemoryCache, UPLOAD_CACHE_TTL_MS, MAX_UPLOAD_CACHE_ENTRIES);
  blobMemoryCache.set(hash, { buffer, createdAt: Date.now() });
  return hash;
}

async function readStickerBlob(hash) {
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error('Referencia de sticker inválida.');
  }
  const cached = blobMemoryCache.get(hash);
  if (cached?.buffer?.length) {
    cached.createdAt = Date.now();
    return cached.buffer;
  }
  const target = blobPath(hash);
  let buffer;
  try {
    buffer = await fs.promises.readFile(target);
  } catch {
    throw new Error('El archivo del sticker no está disponible; vuelve a guardarlo.');
  }
  if (!buffer?.length) {
    throw new Error('El archivo del sticker está vacío; vuelve a guardarlo.');
  }
  pruneTtlMap(blobMemoryCache, UPLOAD_CACHE_TTL_MS, MAX_UPLOAD_CACHE_ENTRIES);
  blobMemoryCache.set(hash, { buffer, createdAt: Date.now() });
  return buffer;
}

function localPart(jid) {
  const cleaned = cleanJid(jid);
  if (!cleaned || typeof cleaned !== 'string') return '';
  return cleaned.split('@')[0].replace(/:\d+$/, '').trim();
}

function collectSenderJids(msgLike, conn) {
  const key = msgLike?.key || {};
  const chat = msgLike?.chat || key.remoteJid || '';
  if (key.fromMe || msgLike?.fromMe) {
    return [
      conn?.user?.jid,
      conn?.user?.id,
      conn?.authState?.creds?.me?.id,
      conn?.authState?.creds?.me?.lid,
      conn?.user?.lid,
    ]
      .map(cleanJid)
      .filter(Boolean);
  }

  const candidates = [
    msgLike?.sender,
    key.participantAlt,
    key.participantPN,
    msgLike?.participantAlt,
    msgLike?.participant,
    key.participant,
    key.remoteJidAlt,
    key.remoteJidPN,
    !isGroupJid(chat) ? chat : '',
    !isGroupJid(key.remoteJid) ? key.remoteJid : '',
  ];

  return [...new Set(candidates.map(cleanJid).filter((v) => typeof v === 'string' && v.length > 0))];
}

async function resolveUserIdentity(msgLike, conn) {
  const candidates = collectSenderJids(msgLike, conn);
  const chatId = cleanJid(msgLike?.chat || msgLike?.key?.remoteJid || '');
  let phoneKey = '';
  let lidKey = '';

  for (const jid of candidates) {
    if (isLidJid(jid)) {
      if (!lidKey) lidKey = localPart(jid);
      if (!phoneKey) {
        const syncPhone = resolveJidToPhone(jid, conn);
        if (syncPhone) phoneKey = syncPhone;
      }
    } else if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us')) {
      const digits = localPart(jid).replace(/\D/g, '');
      if (digits && !phoneKey) phoneKey = digits;
    }
  }

  if (!phoneKey && lidKey) {
    const resolved = await resolveAnyJid(`${lidKey}@lid`, conn, chatId).catch(() => null);
    if (resolved && !isLidJid(resolved)) {
      const digits = localPart(resolved).replace(/\D/g, '');
      if (digits) phoneKey = digits;
    }
  }

  if (phoneKey && !lidKey) {
    const mappedLid = getLidForJid(`${phoneKey}@s.whatsapp.net`, conn);
    if (mappedLid) lidKey = localPart(mappedLid);
  }

  const fallbackKey = candidates.length ? localPart(candidates[0]) : '';
  const primaryKey = phoneKey || lidKey || fallbackKey;
  return { primaryKey, phoneKey, lidKey };
}

async function getUserRecord(msgLike, conn, create = false) {
  const store = loadStore();
  const { primaryKey, phoneKey, lidKey } = await resolveUserIdentity(msgLike, conn);
  if (!primaryKey) return { key: '', user: null };

  if (phoneKey && lidKey && phoneKey !== lidKey && store.users[lidKey]) {
    const legacy = store.users[lidKey];
    const target = store.users[phoneKey] || {
      autoReact: false,
      repeats: DEFAULT_REPEATS,
      stickers: {},
    };
    target.autoReact = Boolean(target.autoReact || legacy.autoReact);
    if (target.repeats === DEFAULT_REPEATS && legacy.repeats !== DEFAULT_REPEATS) {
      target.repeats = clampRepeats(legacy.repeats, DEFAULT_REPEATS);
    }
    const mergedStickers = { ...(legacy.stickers || {}), ...(target.stickers || {}) };
    const entries = Object.entries(mergedStickers).slice(0, MAX_STICKERS_PER_USER);
    target.stickers = Object.fromEntries(entries);
    store.users[phoneKey] = target;
    delete store.users[lidKey];
    await scheduleSave(false);
  }

  let user = store.users[primaryKey] || null;
  if (!user && create) {
    user = {
      autoReact: false,
      repeats: DEFAULT_REPEATS,
      stickers: {},
    };
    store.users[primaryKey] = user;
  }

  if (user) {
    if (!user.stickers || typeof user.stickers !== 'object') user.stickers = {};
    if (typeof user.autoReact !== 'boolean') user.autoReact = false;
    user.repeats = clampRepeats(user.repeats, DEFAULT_REPEATS);
  }

  return { key: primaryKey, user };
}

function isBotJid(conn, jid) {
  const clean = cleanJid(jid);
  if (!clean) return false;
  const botCandidates = [
    conn?.user?.jid,
    conn?.user?.id,
    conn?.authState?.creds?.me?.id,
    conn?.authState?.creds?.me?.lid,
    conn?.user?.lid,
  ]
    .map(cleanJid)
    .filter(Boolean);
  return botCandidates.some((botJid) => areJidsSameUser(clean, botJid));
}

function resolveBotGroupParticipant(conn, chatId, hintJid = '') {
  const botPn = cleanJid(conn?.user?.jid || conn?.user?.id || conn?.authState?.creds?.me?.id || '');
  const botLid = cleanJid(conn?.authState?.creds?.me?.lid || conn?.user?.lid || '');
  const meta = conn?.chats?.[chatId]?.metadata;
  const prefersLid =
    isLidJid(hintJid) ||
    meta?.addressingMode === 'lid' ||
    Boolean(meta?.participants?.some((p) => isLidJid(p?.id || p?.jid)));

  if (prefersLid && botLid) return jidNormalizedUser(botLid);
  if (botPn) return jidNormalizedUser(botPn);
  if (botLid) return jidNormalizedUser(botLid);
  return '';
}

function normalizeGroupParticipant(conn, chatId, rawParticipant, fromMe) {
  const cleanRaw = cleanJid(rawParticipant);
  if (fromMe) {
    if (cleanRaw && isBotJid(conn, cleanRaw)) return jidNormalizedUser(cleanRaw);
    return resolveBotGroupParticipant(conn, chatId, cleanRaw);
  }
  if (!cleanRaw) return '';
  return jidNormalizedUser(cleanRaw);
}

function findStoredMessage(conn, chatId, messageId) {
  if (!conn || !messageId) return null;
  const inChat = conn.chats?.[chatId]?.messages?.[messageId];
  if (inChat?.key?.id === messageId) return inChat;
  const loaded = conn.loadMessage?.(messageId);
  if (loaded?.key?.id === messageId) return loaded;
  return null;
}

function normalizeParentMessageKey(conn, chatId, rawKey) {
  const targetChat = cleanJid(rawKey?.remoteJid || chatId || '');
  const id = String(rawKey?.id || '').trim();
  if (!targetChat || !id) {
    throw new Error('No se pudo identificar el mensaje objetivo.');
  }

  const stored = findStoredMessage(conn, targetChat, id);
  if (stored?.key?.id === id) {
    const fromMe = Boolean(stored.key.fromMe);
    if (isGroupJid(targetChat)) {
      const participant = normalizeGroupParticipant(
        conn,
        targetChat,
        stored.key.participant || stored.participant || rawKey?.participant,
        fromMe,
      );
      return {
        remoteJid: targetChat,
        id,
        fromMe,
        ...(participant ? { participant } : {}),
      };
    }
    return {
      remoteJid: cleanJid(stored.key.remoteJid) || targetChat,
      id,
      fromMe,
    };
  }

  const fromMe = Boolean(rawKey?.fromMe) || isBotJid(conn, rawKey?.participant);
  if (isGroupJid(targetChat)) {
    const participant = normalizeGroupParticipant(conn, targetChat, rawKey?.participant, fromMe);
    return {
      remoteJid: targetChat,
      id,
      fromMe,
      ...(participant ? { participant } : {}),
    };
  }

  return {
    remoteJid: targetChat,
    id,
    fromMe,
  };
}

function resolveQuotedTargetKey(conn, m) {
  const normalized = normalizeMessageContent(m?.message) || m?.message || {};
  let rawContextInfo = null;
  for (const val of Object.values(normalized)) {
    if (val && typeof val === 'object' && val.contextInfo?.stanzaId) {
      rawContextInfo = val.contextInfo;
      break;
    }
  }
  if (!rawContextInfo && m?.msg?.contextInfo?.stanzaId) {
    rawContextInfo = m.msg.contextInfo;
  }

  const id = rawContextInfo?.stanzaId || m?.quoted?.id || '';
  const participant =
    rawContextInfo?.participant ||
    m?.quoted?.vM?.participant ||
    m?.quoted?.sender ||
    '';
  const fromMe = Boolean(m?.quoted?.fromMe) || isBotJid(conn, participant);

  return normalizeParentMessageKey(conn, m.chat, {
    remoteJid: m.chat,
    id,
    participant,
    fromMe,
  });
}

async function reactMessage(conn, m, emoji) {
  if (!m?.key?.id || !m?.chat) return;
  try {
    if (typeof m.react === 'function') {
      await m.react(emoji);
      return;
    }
    const sent = await conn?.sendMessage?.(m.chat, {
      react: { text: emoji, key: m.key },
    });
    const sentId = sent?.key?.id;
    if (sentId) {
      pruneTtlMap(botSentReactionIds, PROCESSED_REACTION_TTL_MS, MAX_PROCESSED_REACTIONS);
      botSentReactionIds.set(sentId, Date.now());
    }
  } catch {}
}

async function prepareCachedStickerMessage(conn, buffer, hash, forceFresh = false) {
  const botId = localPart(conn?.user?.jid || conn?.user?.id || 'default') || 'default';
  const cacheKey = `${botId}:${hash}`;
  const animated = isAnimatedWebp(buffer);

  pruneTtlMap(uploadedMediaCache, UPLOAD_CACHE_TTL_MS, MAX_UPLOAD_CACHE_ENTRIES);

  if (!forceFresh) {
    const hit = uploadedMediaCache.get(cacheKey);
    if (hit?.stickerObj && Date.now() - hit.createdAt < UPLOAD_CACHE_TTL_MS) {
      return {
        stickerMessage: proto.Message.StickerMessage.fromObject({
          ...hit.stickerObj,
          isAnimated: animated,
          premium: 1,
          isAiSticker: false,
          stickerSentTs: Date.now(),
        }),
        fromCache: true,
        cacheKey,
      };
    }
  }

  const media = await prepareWAMessageMedia(
    { sticker: buffer, isAnimated: animated },
    { upload: conn.waUploadToServer },
  );
  const prepared = media?.stickerMessage;
  if (!prepared) {
    throw new Error('No se pudo preparar el sticker en WhatsApp.');
  }

  const plainObj = proto.Message.StickerMessage.toObject(prepared);
  uploadedMediaCache.set(cacheKey, {
    stickerObj: plainObj,
    createdAt: Date.now(),
  });

  return {
    stickerMessage: proto.Message.StickerMessage.fromObject({
      ...plainObj,
      isAnimated: animated,
      premium: 1,
      isAiSticker: false,
      stickerSentTs: Date.now(),
    }),
    fromCache: false,
    cacheKey,
  };
}

function makeRelayMessageId(conn) {
  const botJid = conn?.user?.id || conn?.user?.jid || '';
  if (typeof generateMessageIDV2 === 'function') {
    try {
      return generateMessageIDV2(botJid);
    } catch {}
  }
  return `3EB0${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
}

async function sendStickerReaction(conn, chatId, hash, rawParentKey, repeats = DEFAULT_REPEATS) {
  if (!conn?.relayMessage || !conn?.waUploadToServer) {
    throw new Error('El socket de WhatsApp no está disponible.');
  }

  const buffer = await readStickerBlob(hash);
  const parentMessageKey = normalizeParentMessageKey(conn, chatId, rawParentKey);
  const totalRepeats = clampRepeats(repeats, DEFAULT_REPEATS);

  let prepared = await prepareCachedStickerMessage(conn, buffer, hash, false);

  for (let i = 0; i < totalRepeats; i++) {
    const payload = {
      messageContextInfo: {
        messageAssociation: {
          associationType: STICKER_ANNOTATION_TYPE,
          parentMessageKey,
        },
      },
      stickerMessage: prepared.stickerMessage,
    };
    const messageId = makeRelayMessageId(conn);
    try {
      await conn.relayMessage(chatId, payload, { messageId });
    } catch (err) {
      if (i === 0 && prepared.fromCache) {
        uploadedMediaCache.delete(prepared.cacheKey);
        prepared = await prepareCachedStickerMessage(conn, buffer, hash, true);
        payload.stickerMessage = prepared.stickerMessage;
        await conn.relayMessage(chatId, payload, { messageId: makeRelayMessageId(conn) });
      } else {
        throw err;
      }
    }
    if (i < totalRepeats - 1) await sleep(REACT_DELAY_MS);
  }
}

function pickVisualTarget(m) {
  for (const candidate of [m?.quoted, m]) {
    if (!candidate || typeof candidate.download !== 'function') continue;
    const media = candidate.msg || candidate.mediaMessage?.[candidate.mediaType] || candidate;
    const mime = String(media?.mimetype || '').toLowerCase();
    const fileName = String(media?.fileName || '').toLowerCase();
    const mtype = String(candidate.mtype || candidate.mediaType || '');

    const isSticker =
      mtype === 'stickerMessage' ||
      mtype === 'audioStickerMessage' ||
      Boolean(candidate?.msg?.stickerMessage) ||
      mime.includes('webp') ||
      fileName.endsWith('.webp');
    const isGif = mime === 'image/gif' || Boolean(media?.gifPlayback) || fileName.endsWith('.gif');
    const isVideo =
      mtype === 'videoMessage' ||
      mime.startsWith('video/') ||
      /\.(?:mp4|webm|mov|mkv|m4v)$/.test(fileName);
    const isImage =
      !isSticker &&
      (mtype === 'imageMessage' ||
        mime.startsWith('image/') ||
        /\.(?:png|jpe?g|avif|bmp)$/.test(fileName));

    if (isSticker || isImage || isVideo || isGif) {
      return {
        target: candidate,
        media,
        isSticker,
        isImage,
        isVideo,
        isGif,
      };
    }
  }
  return null;
}

async function buildWebpForSave(visual, mode = 'default') {
  const rawBuffer = toBuffer(await visual.target.download());
  if (!rawBuffer?.length) {
    throw new Error('El archivo multimedia está vacío.');
  }
  if (rawBuffer.length > MAX_SOURCE_BYTES) {
    throw new Error('El archivo supera el límite de 25 MB.');
  }

  if (isValidWebp(rawBuffer) && mode === 'default' && rawBuffer.length <= MAX_STICKER_BYTES) {
    return rawBuffer;
  }

  const animatedSource =
    visual.isVideo ||
    visual.isGif ||
    Boolean(visual.media?.isAnimated) ||
    isAnimatedWebp(rawBuffer);

  const converted = await createSticker(rawBuffer, {
    isAnimated: animatedSource,
    mode,
    maxSeconds: 12,
  });

  if (!isValidWebp(converted) || !converted.length) {
    throw new Error('No se pudo convertir el archivo a sticker WebP.');
  }
  if (converted.length > MAX_STICKER_BYTES) {
    throw new Error('El sticker resultante supera 1 MB; usa un clip más corto.');
  }
  return converted;
}

function parseSaveArguments(rawArgs) {
  let mode = 'default';
  const tokens = [];

  for (const token of rawArgs) {
    const lower = token.toLowerCase();
    if (lower === '-crop' || lower === '--crop' || lower === '-full' || lower === '--full' || lower === '-c') {
      mode = 'crop';
    } else if (lower === '-circle' || lower === '--circle' || lower === '-redondo' || lower === '--redondo' || lower === '-r') {
      mode = 'circle';
    } else {
      tokens.push(token);
    }
  }

  return { mode, tokens };
}

function isBlockedInContext(chatId, senderJid) {
  const chatData = global.db?.data?.chats?.[chatId];
  if (chatData?.isBanned) return true;
  const userData = senderJid ? global.db?.data?.users?.[senderJid] : null;
  if (userData?.banned) return true;
  return false;
}

async function processIncomingReaction({
  conn,
  chatId,
  reactionMsgKey,
  targetMsgKey,
  emoji,
  senderHint,
  timestampMs,
}) {
  if (!emoji || !chatId || !targetMsgKey?.id) return;
  if (chatId === 'status@broadcast' || chatId.endsWith('@broadcast') || chatId.endsWith('@newsletter')) return;
  if (isBaileysMessageId(reactionMsgKey?.id)) return;

  const isFromMe = Boolean(reactionMsgKey?.fromMe);
  if (global.opts?.self && !isFromMe) return;

  if (timestampMs > 0 && Date.now() - timestampMs > MAX_REACTION_AGE_MS) return;

  const { key: normEmoji } = normalizeStickerAlias(emoji);
  if (!normEmoji) return;

  const dedupeKey = `${chatId}:${reactionMsgKey?.id || ''}:${targetMsgKey.id}:${normEmoji}`;
  pruneTtlMap(processedReactions, PROCESSED_REACTION_TTL_MS, MAX_PROCESSED_REACTIONS);
  if (reactionMsgKey?.id && processedReactions.has(dedupeKey)) return;
  if (reactionMsgKey?.id) processedReactions.set(dedupeKey, Date.now());

  if (isBlockedInContext(chatId, senderHint)) return;

  const { key: userId, user } = await getUserRecord(
    {
      chat: chatId,
      sender: senderHint || '',
      key: reactionMsgKey,
      fromMe: isFromMe,
    },
    conn,
    false,
  );

  if (!userId || !user?.autoReact) return;
  const entry = user.stickers?.[normEmoji];
  if (!entry?.hash) return;

  if (inFlightAutoReactUsers.has(userId)) return;
  pruneTtlMap(userAutoReactCooldown, AUTO_REACT_COOLDOWN_MS * 4, MAX_PROCESSED_REACTIONS);
  const lastAt = userAutoReactCooldown.get(userId) || 0;
  if (Date.now() - lastAt < AUTO_REACT_COOLDOWN_MS) return;

  inFlightAutoReactUsers.add(userId);
  userAutoReactCooldown.set(userId, Date.now());
  try {
    await sendStickerReaction(conn, chatId, entry.hash, targetMsgKey, user.repeats);
  } catch (e) {
    console.error('[sreact] Error en auto-reacción:', e?.message || e);
  } finally {
    inFlightAutoReactUsers.delete(userId);
  }
}

function bindReactionListener(conn) {
  if (!conn?.ev || typeof conn.ev.on !== 'function') return;
  const existing = conn[REACTION_LISTENER_SYM];
  if (existing && existing.__owner === bindReactionListener) return;
  if (existing && typeof conn.ev.off === 'function') {
    conn.ev.off('messages.reaction', existing);
  }

  const listener = async (updates) => {
    if (!Array.isArray(updates)) return;
    for (const item of updates) {
      const reaction = item?.reaction;
      const targetKey = item?.key;
      const reactionKey = reaction?.key;
      const chatId = cleanJid(reactionKey?.remoteJid || targetKey?.remoteJid || '');
      if (!reaction?.text || !chatId || !targetKey?.id) continue;
      const tsMs = extractTimestampMs(reaction.senderTimestampMs);
      await processIncomingReaction({
        conn,
        chatId,
        reactionMsgKey: reactionKey,
        targetMsgKey: {
          remoteJid: targetKey.remoteJid || chatId,
          id: targetKey.id,
          participant: targetKey.participant,
          fromMe: targetKey.fromMe,
        },
        emoji: reaction.text,
        senderHint: '',
        timestampMs: tsMs,
      });
    }
  };

  listener.__owner = bindReactionListener;
  conn[REACTION_LISTENER_SYM] = listener;
  conn.ev.on('messages.reaction', listener);
}

if (global.conn?.ev) {
  bindReactionListener(global.conn);
}

function buildHelpText(usedPrefix, user) {
  const savedCount = user ? Object.keys(user.stickers || {}).length : 0;
  const state = user?.autoReact ? 'ACTIVADO ✅' : 'DESACTIVADO ❌';
  const repeats = user?.repeats ?? DEFAULT_REPEATS;

  return (
    `✦ *Sticker React* ✦\n` +
    `▸ Estado: *${state}* • Guardados: *${savedCount}/${MAX_STICKERS_PER_USER}* • Ráfaga: *x${repeats}*\n\n` +
    `▸ *Guardar / reemplazar:*\n` +
    `  ${usedPrefix}sreact save <emoji|nombre> _(cita sticker, imagen, GIF o video)_\n` +
    `  _Opcional:_ *-crop* o *-circle*\n` +
    `▸ *Auto-reacción:* ${usedPrefix}sreact on • off • toggle\n` +
    `▸ *Ráfaga:* ${usedPrefix}sreact count <${MIN_REPEATS}-${MAX_REPEATS}>\n` +
    `▸ *Reaccionar:* ${usedPrefix}sreact <emoji|nombre> [1-${MAX_REPEATS}] _(citando mensaje)_\n` +
    `▸ *Ver sticker:* ${usedPrefix}sreact get <emoji|nombre>\n` +
    `▸ *Renombrar:* ${usedPrefix}sreact rename <actual> <nuevo>\n` +
    `▸ *Listar:* ${usedPrefix}sreact list\n` +
    `▸ *Borrar:* ${usedPrefix}sreact del <emoji|nombre> • ${usedPrefix}sreact clear`
  );
}

const handler = async (m, { conn, text, usedPrefix }) => {
  bindReactionListener(conn);

  const args = String(text || '').trim().split(/\s+/).filter(Boolean);
  const rawSub = args[0] || '';
  const sub = rawSub.toLowerCase();

  if (!sub || sub === 'help' || sub === 'ayuda') {
    const { user } = await getUserRecord(m, conn, false);
    return m.reply(buildHelpText(usedPrefix, user));
  }

  if (sub === 'on' || sub === 'enable' || sub === 'activar') {
    const { user } = await getUserRecord(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');
    user.autoReact = true;
    await scheduleSave(true);
    return m.reply(`✅ Auto-reacción *ACTIVADA* (ráfaga *x${user.repeats}*).`);
  }

  if (sub === 'off' || sub === 'disable' || sub === 'desactivar') {
    const { user } = await getUserRecord(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');
    user.autoReact = false;
    await scheduleSave(true);
    return m.reply('✅ Auto-reacción *DESACTIVADA*.');
  }

  if (sub === 'toggle') {
    const { user } = await getUserRecord(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');
    user.autoReact = !user.autoReact;
    await scheduleSave(true);
    return m.reply(
      user.autoReact
        ? `✅ Auto-reacción *ACTIVADA* (ráfaga *x${user.repeats}*).`
        : '✅ Auto-reacción *DESACTIVADA*.',
    );
  }

  if (sub === 'count' || sub === 'repeats' || sub === 'rafaga' || sub === 'veces') {
    const { user } = await getUserRecord(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');
    if (!args[1]) {
      return m.reply(
        `✦ Tu ráfaga actual es *x${user.repeats}*.\nUsa *${usedPrefix}sreact count <${MIN_REPEATS}-${MAX_REPEATS}>* para cambiarla.`,
      );
    }
    const parsed = Number.parseInt(args[1], 10);
    if (!Number.isFinite(parsed) || parsed < MIN_REPEATS || parsed > MAX_REPEATS) {
      return m.reply(`✖ Elige un número entre *${MIN_REPEATS}* y *${MAX_REPEATS}*.`);
    }
    user.repeats = parsed;
    await scheduleSave(true);
    return m.reply(`✅ Ráfaga configurada en *x${user.repeats}* por reacción.`);
  }

  if (sub === 'save' || sub === 'add' || sub === 'set' || sub === 'guardar') {
    const { mode, tokens } = parseSaveArguments(args.slice(1));
    if (!tokens.length) {
      return m.reply(`✖ Escribe un emoji o nombre. Ejemplo: *${usedPrefix}sreact save 🔥*`);
    }
    if (tokens.length > 1) {
      return m.reply(`✖ Usa un solo emoji o nombre sin espacios (ej: *${usedPrefix}sreact save 🔥*).`);
    }

    const { key: aliasKey, label: aliasLabel } = normalizeStickerAlias(tokens[0]);
    if (!aliasKey) {
      return m.reply('✖ El nombre o emoji indicado no es válido.');
    }
    if (aliasLabel.length > MAX_ALIAS_LENGTH) {
      return m.reply(`✖ El nombre no puede superar ${MAX_ALIAS_LENGTH} caracteres.`);
    }
    if (RESERVED_SUBCOMMANDS.has(aliasKey)) {
      return m.reply(`✖ *${aliasLabel}* es una palabra reservada del comando; elige otro nombre o un emoji.`);
    }

    const visual = pickVisualTarget(m);
    if (!visual) {
      return m.reply('✖ Cita un sticker, imagen, GIF o video (o envíalo junto al comando) para guardarlo.');
    }

    const { user } = await getUserRecord(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');

    const existing = user.stickers[aliasKey];
    if (!existing && Object.keys(user.stickers).length >= MAX_STICKERS_PER_USER) {
      return m.reply(
        `✖ Alcanzaste el límite de *${MAX_STICKERS_PER_USER}* stickers. Borra alguno con *${usedPrefix}sreact del <emoji>*.`,
      );
    }

    await reactMessage(conn, m, '⏳');
    try {
      const webpBuffer = await buildWebpForSave(visual, mode);
      const hash = await writeStickerBlob(webpBuffer);
      const previousHash = existing?.hash && existing.hash !== hash ? existing.hash : null;

      user.stickers[aliasKey] = {
        hash,
        label: aliasLabel,
        animated: isAnimatedWebp(webpBuffer),
        updatedAt: Date.now(),
      };

      await scheduleSave(true);
      if (previousHash) await cleanupUnreferencedHashes([previousHash]);
      await reactMessage(conn, m, '✅');

      const total = Object.keys(user.stickers).length;
      const actionLabel = existing ? '♻️ Sticker actualizado' : '✅ Sticker guardado';
      return m.reply(`${actionLabel} para *${aliasLabel}* _(${total}/${MAX_STICKERS_PER_USER})_.`);
    } catch (e) {
      await reactMessage(conn, m, '❌');
      return m.reply(`❌ Error al guardar el sticker: ${e?.message || e}`);
    }
  }

  if (sub === 'list' || sub === 'lista' || sub === 'ls' || sub === 'info') {
    const { user } = await getUserRecord(m, conn, false);
    const entries = user ? Object.entries(user.stickers) : [];
    if (!entries.length) {
      return m.reply(`No tienes stickers guardados aún.\nUsa *${usedPrefix}sreact save <emoji>* citando un sticker.`);
    }
    const state = user.autoReact ? 'ACTIVADO ✅' : 'DESACTIVADO ❌';
    const lines = entries.map(([key, item], index) => {
      const badge = item?.animated ? '🎞️' : '🖼️';
      return `${index + 1}. ${badge} *${item?.label || key}*`;
    });
    return m.reply(
      `✦ *Tus Stickers (${entries.length}/${MAX_STICKERS_PER_USER})* ✦\n\n` +
        `${lines.join('\n')}\n\n` +
        `▸ Auto-reacción: *${state}*\n` +
        `▸ Ráfaga: *x${user.repeats}*`,
    );
  }

  if (sub === 'get' || sub === 'send' || sub === 'ver') {
    if (!args[1]) {
      return m.reply(`✖ Indica el emoji o nombre del sticker: *${usedPrefix}sreact get <emoji>*.`);
    }
    const { key: aliasKey } = normalizeStickerAlias(args[1]);
    const { user } = await getUserRecord(m, conn, false);
    const entry = aliasKey ? user?.stickers?.[aliasKey] : null;
    if (!entry?.hash) {
      return m.reply(`✖ No tienes un sticker guardado como *${args[1]}*.`);
    }
    try {
      const buffer = await readStickerBlob(entry.hash);
      return await conn.sendMessage(m.chat, { sticker: buffer }, { quoted: m });
    } catch (e) {
      return m.reply(`❌ ${e?.message || e}`);
    }
  }

  if (sub === 'rename' || sub === 'mv' || sub === 'renombrar') {
    if (!args[1] || !args[2]) {
      return m.reply(`✖ Uso: *${usedPrefix}sreact rename <actual> <nuevo>*.`);
    }
    const { key: fromKey } = normalizeStickerAlias(args[1]);
    const { key: toKey, label: toLabel } = normalizeStickerAlias(args[2]);
    if (!fromKey || !toKey) {
      return m.reply('✖ Debes indicar nombres o emojis válidos.');
    }
    if (toLabel.length > MAX_ALIAS_LENGTH) {
      return m.reply(`✖ El nuevo nombre no puede superar ${MAX_ALIAS_LENGTH} caracteres.`);
    }
    if (RESERVED_SUBCOMMANDS.has(toKey)) {
      return m.reply(`✖ *${toLabel}* es una palabra reservada del comando.`);
    }

    const { user } = await getUserRecord(m, conn, false);
    const sourceEntry = user?.stickers?.[fromKey];
    if (!sourceEntry) {
      return m.reply(`✖ No tienes un sticker guardado como *${args[1]}*.`);
    }

    const replacedHash =
      fromKey !== toKey && user.stickers[toKey]?.hash !== sourceEntry.hash
        ? user.stickers[toKey]?.hash
        : null;

    delete user.stickers[fromKey];
    user.stickers[toKey] = {
      ...sourceEntry,
      label: toLabel,
      updatedAt: Date.now(),
    };

    await scheduleSave(true);
    if (replacedHash) await cleanupUnreferencedHashes([replacedHash]);
    return m.reply(`✅ Sticker renombrado de *${sourceEntry.label || args[1]}* a *${toLabel}*.`);
  }

  if (sub === 'del' || sub === 'delete' || sub === 'remove' || sub === 'rm' || sub === 'borrar') {
    const targets = args.slice(1);
    if (!targets.length) {
      return m.reply(`✖ Indica el emoji o nombre a borrar: *${usedPrefix}sreact del <emoji>*.`);
    }
    const { user } = await getUserRecord(m, conn, false);
    if (!user || !Object.keys(user.stickers).length) {
      return m.reply('No tienes stickers guardados.');
    }

    const removedLabels = [];
    const missingLabels = [];
    const candidateHashes = [];

    for (const rawTarget of targets) {
      const { key: aliasKey, label } = normalizeStickerAlias(rawTarget);
      const entry = aliasKey ? user.stickers[aliasKey] : null;
      if (entry) {
        removedLabels.push(entry.label || label);
        if (entry.hash) candidateHashes.push(entry.hash);
        delete user.stickers[aliasKey];
      } else {
        missingLabels.push(label || rawTarget);
      }
    }

    if (!removedLabels.length) {
      return m.reply(`✖ No tienes sticker guardado como *${missingLabels.join(', ')}*.`);
    }

    await scheduleSave(true);
    await cleanupUnreferencedHashes(candidateHashes);

    const suffix = missingLabels.length ? `\n_(No encontrados: ${missingLabels.join(', ')})_` : '';
    return m.reply(`✅ Eliminado: *${removedLabels.join(', ')}*.${suffix}`);
  }

  if (sub === 'clear' || sub === 'reset' || sub === 'vaciar') {
    const { user } = await getUserRecord(m, conn, false);
    const entries = user ? Object.values(user.stickers) : [];
    if (!entries.length) {
      return m.reply('No tienes stickers guardados.');
    }
    const hashes = entries.map((item) => item?.hash).filter(Boolean);
    user.stickers = {};
    await scheduleSave(true);
    await cleanupUnreferencedHashes(hashes);
    return m.reply(`✅ Se eliminaron tus *${entries.length}* stickers guardados.`);
  }

  const { key: triggerKey } = normalizeStickerAlias(rawSub);
  const { user } = await getUserRecord(m, conn, false);
  const entry = triggerKey ? user?.stickers?.[triggerKey] : null;
  if (!entry?.hash) {
    return m.reply(
      `✖ No tienes un sticker guardado como *${rawSub}*.\nUsa *${usedPrefix}sreact list* para ver los tuyos o *${usedPrefix}sreact* para ver la ayuda.`,
    );
  }
  if (!m.quoted) {
    return m.reply('✖ Cita el mensaje al que quieres reaccionar.');
  }

  let burst = user.repeats;
  if (args[1]) {
    const requested = Number.parseInt(args[1], 10);
    if (!Number.isFinite(requested) || requested < MIN_REPEATS || requested > MAX_REPEATS) {
      return m.reply(`✖ La cantidad de ráfaga debe estar entre *${MIN_REPEATS}* y *${MAX_REPEATS}*.`);
    }
    burst = requested;
  }

  await reactMessage(conn, m, '⏳');
  try {
    const targetKey = resolveQuotedTargetKey(conn, m);
    await sendStickerReaction(conn, m.chat, entry.hash, targetKey, burst);
    await reactMessage(conn, m, '✅');
  } catch (e) {
    await reactMessage(conn, m, '❌');
    return m.reply(`❌ Error: ${e?.message || e}`);
  }
};

handler.before = async function (m, { conn, chatUpdate }) {
  bindReactionListener(conn);

  if (chatUpdate?.type && chatUpdate.type !== 'notify') return;
  if (!m?.message || m.isBaileys) return;

  const content = normalizeMessageContent(m.message) || m.message;
  const reaction = content?.reactionMessage;
  if (!reaction?.text || !reaction?.key?.id) return;

  const tsMs = extractTimestampMs(reaction.senderTimestampMs || m.messageTimestamp);
  await processIncomingReaction({
    conn,
    chatId: m.chat,
    reactionMsgKey: m.key,
    targetMsgKey: reaction.key,
    emoji: reaction.text,
    senderHint: m.sender,
    timestampMs: tsMs,
  });
};

handler.help = [
  'sreact save <emoji>',
  'sreact on / off',
  'sreact count <1-5>',
  'sreact list',
  'sreact get <emoji>',
  'sreact rename <actual> <nuevo>',
  'sreact del <emoji>',
  'sreact clear',
  'sreact <emoji>',
];
handler.tags = ['tools'];
handler.command = ['sreact', 'sreaccion', 'stickreact'];

export default handler;

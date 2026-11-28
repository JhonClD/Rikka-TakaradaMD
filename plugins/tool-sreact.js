/*
 ☆ Plugin: Sticker React (sreact)
 ☆ Reacciona con stickers en WhatsApp.
 ☆ Adaptado a Rikka-TakaradaMD desde el sistema sreact de Aethero
 ☆ (Syllkom/Aethero, rama essentials).
 ☆
 ☆ Comandos (con el prefijo del bot, p. ej. /):
 ☆   /sreact save <emoji|nombre> (citando un sticker) → guarda el sticker
 ☆   /sreact on / off → activa/desactiva tu auto-reacción
 ☆   /sreact list → tus stickers guardados y el estado
 ☆   /sreact del <emoji|nombre> → borra un sticker guardado
 ☆   /sreact <emoji|nombre> (citando un mensaje) → reacciona con ese sticker
 ☆
 ☆ Auto-reacción: cuando reaccionas con un emoji a un mensaje y tienes la
 ☆ auto-reacción activada + un sticker guardado para ese emoji, el bot añade
 ☆ ese sticker como reacción al mismo mensaje (3 veces, como en Aethero).
 ☆
 ☆ Los stickers se guardan por usuario en database/sreact.json (gitignored,
 ☆ no se sube al repo). La clave del usuario resuelve LID → número cuando
 ☆ hay mapeo, igual que handler.js, para que sea el mismo usuario en el DM
 ☆ (número) y en los grupos (LID).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prepareWAMessageMedia } from 'baileys';
import { DATA_DIR } from '../src/funcion/paths.js';
import { toBuffer } from '../src/libraries/sticker.js';

const SREACT_FILE = path.join(DATA_DIR, 'sreact.json');
const MAX_STICKERS_PER_USER = 30;
const MAX_STICKER_BYTES = 1024 * 1024; // 1 MB por sticker guardado
const REACT_REPEATS = 3;
const REACT_DELAY_MS = 350;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let storeCache = null;

function loadStore() {
  if (storeCache) return storeCache;
  let data = { users: {} };
  try {
    if (fs.existsSync(SREACT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SREACT_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object') {
        data = parsed;
      }
    }
  } catch (e) {
    console.error('[sreact] No se pudo leer el archivo de stickers, se empieza vacío:', e?.message || e);
  }
  storeCache = data;
  return storeCache;
}

function saveStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SREACT_FILE, JSON.stringify(storeCache, null, 2));
  } catch (e) {
    console.error('[sreact] No se pudo guardar el archivo de stickers:', e?.message || e);
  }
}

// Clave estable del usuario: resuelve LID → número cuando hay mapeo
// (igual que handler.js), si no usa el local part del sender tal cual.
function userKey(m, conn) {
  const raw = typeof m?.sender === 'string' ? m.sender : '';
  const local = raw.split('@')[0].replace(/:\d+$/, '');
  if (raw.endsWith('@lid')) {
    const pnUser = conn?.signalRepository?.lidMapping?.mappingCache?.get(`lid:${local}`);
    if (pnUser && typeof pnUser === 'string' && pnUser.includes('@')) {
      return pnUser.split('@')[0].replace(/:\d+$/, '');
    }
  }
  return local;
}

function getUser(m, conn, create = false) {
  const store = loadStore();
  const key = userKey(m, conn);
  if (!key) return null;
  if (!store.users[key]) {
    if (!create) return null;
    store.users[key] = { autoReact: false, stickers: {} };
  }
  const user = store.users[key];
  if (!user.stickers || typeof user.stickers !== 'object') user.stickers = {};
  if (typeof user.autoReact !== 'boolean') user.autoReact = false;
  return user;
}

// Envía el sticker como reacción al mensaje indicado (associationType 11).
async function sendStickerReaction(conn, chatId, buffer, parentKey) {
  const media = await prepareWAMessageMedia({ sticker: buffer }, { upload: conn.waUploadToServer });
  const stickerMessage = media?.stickerMessage;
  if (!stickerMessage) throw new Error('No se pudo preparar el sticker.');
  stickerMessage.premium = 1;
  stickerMessage.isAiSticker = false;

  const parentMessageKey = {
    remoteJid: parentKey?.remoteJid || chatId,
    id: parentKey?.id || '',
    participant: parentKey?.participant || chatId,
    fromMe: parentKey?.fromMe ?? false,
  };
  if (!parentMessageKey.id) throw new Error('No se pudo identificar el mensaje objetivo.');

  for (let i = 0; i < REACT_REPEATS; i++) {
    const payload = {
      messageContextInfo: { messageAssociation: { associationType: 11, parentMessageKey } },
      stickerMessage,
    };
    const msgId = '3EB0' + crypto.randomBytes(8).toString('hex').toUpperCase();
    await conn.relayMessage(chatId, payload, { messageId: msgId });
    if (i < REACT_REPEATS - 1) await sleep(REACT_DELAY_MS);
  }
}

const handler = async (m, { conn, text, usedPrefix }) => {
  const args = String(text || '').trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || '').toLowerCase();
  const name = args[1] ? args[1].trim() : '';

  const helpText =
    `✦ *Sticker React* ✦\n\n` +
    `▸ *Guardar:* ${usedPrefix}sreact save <emoji> (citando un sticker)\n` +
    `▸ *Auto-reacción:* ${usedPrefix}sreact on • ${usedPrefix}sreact off\n` +
    `▸ *Ver:* ${usedPrefix}sreact list\n` +
    `▸ *Borrar:* ${usedPrefix}sreact del <emoji>\n` +
    `▸ *Reaccionar:* ${usedPrefix}sreact <emoji> (citando un mensaje)\n\n` +
    `Con la auto-reacción activada, cuando reaccionas con un emoji a un mensaje el bot añade tu sticker guardado para ese emoji.`;

  if (sub === 'on') {
    const user = getUser(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');
    user.autoReact = true;
    saveStore();
    return m.reply('✅ Modo auto-reacción *ACTIVADO* para tu usuario.');
  }

  if (sub === 'off') {
    const user = getUser(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');
    user.autoReact = false;
    saveStore();
    return m.reply('✅ Modo auto-reacción *DESACTIVADO* para tu usuario.');
  }

  if (sub === 'save' || sub === 'add') {
    if (!m.quoted || (m.quoted.mtype !== 'stickerMessage' && !m.quoted?.msg?.stickerMessage)) {
      return m.reply('✖ Cita un sticker para guardarlo.');
    }
    if (!name) return m.reply('✖ Escribe un nombre o un emoji para el sticker.');
    const user = getUser(m, conn, true);
    if (!user) return m.reply('❌ No se pudo identificar tu usuario.');
    if (user.stickers[name]) return m.reply(`✖ Ya tienes un sticker guardado con el nombre/emoji *${name}*.`);
    if (Object.keys(user.stickers).length >= MAX_STICKERS_PER_USER) {
      return m.reply(`✖ Ya tienes el máximo de ${MAX_STICKERS_PER_USER} stickers guardados. Borra uno con *${usedPrefix}sreact del <emoji>*.`);
    }
    if (m.react) await m.react('⏳').catch(() => {});
    try {
      const buf = toBuffer(await m.quoted.download());
      if (!buf?.length) throw new Error('El sticker citado está vacío.');
      if (buf.length > MAX_STICKER_BYTES) throw new Error('El sticker supera 1 MB.');
      user.stickers[name] = buf.toString('base64');
      saveStore();
      if (m.react) await m.react('✅').catch(() => {});
      return m.reply(`✅ Sticker guardado para *${name}*.`);
    } catch (e) {
      if (m.react) await m.react('❌').catch(() => {});
      return m.reply(`❌ Error al guardar el sticker: ${e?.message || e}`);
    }
  }

  if (sub === 'list' || sub === 'lista') {
    const user = getUser(m, conn, false);
    const keys = user ? Object.keys(user.stickers) : [];
    if (!keys.length) return m.reply('No tienes stickers guardados aún.');
    const state = user.autoReact ? 'ACTIVADO' : 'DESACTIVADO';
    return m.reply(`✦ *Tus stickers:* ✦\n\n${keys.map((k) => `• ${k}`).join('\n')}\n\nAuto-reacción: *${state}*`);
  }

  if (sub === 'del' || sub === 'delete' || sub === 'remove' || sub === 'borrar') {
    if (!name) return m.reply('✖ Escribe el nombre/emoji del sticker a borrar.');
    const user = getUser(m, conn, false);
    if (!user?.stickers?.[name]) return m.reply(`✖ No tienes un sticker con el nombre *${name}*.`);
    delete user.stickers[name];
    saveStore();
    return m.reply(`✅ Sticker *${name}* eliminado.`);
  }

  if (!sub) return m.reply(helpText);

  // /sreact <nombre|emoji> citando un mensaje → reaccionar con ese sticker.
  const user = getUser(m, conn, false);
  if (!user?.stickers?.[sub]) {
    return m.reply(`✖ No tienes un sticker con el nombre *${sub}*.\nUsa *${usedPrefix}sreact list* para ver los tuyos.`);
  }
  if (!m.quoted) return m.reply('✖ Cita el mensaje al que quieres reaccionar.');
  if (m.react) await m.react('⏳').catch(() => {});
  try {
    const buffer = Buffer.from(user.stickers[sub], 'base64');
    const qk = m.quoted.key || {};
    await sendStickerReaction(conn, m.chat, buffer, {
      remoteJid: m.chat,
      id: qk.id || m.quoted.id,
      participant: qk.participant || m.quoted.sender || m.chat,
      fromMe: qk.fromMe ?? m.quoted.fromMe ?? false,
    });
    if (m.react) await m.react('✅').catch(() => {});
  } catch (e) {
    if (m.react) await m.react('❌').catch(() => {});
    return m.reply(`❌ Error: ${e?.message || e}`);
  }
};

// Auto-reacción: se dispara cuando alguien reacciona con un emoji.
// El hook `before` corre para todos los mensajes, incluidas las reacciones
// (mtype reactionMessage), antes del despacho de comandos.
handler.before = async function (m, { conn }) {
  const reaction = m?.message?.reactionMessage;
  if (!reaction || m.fromMe) return;
  const emoji = reaction.text;
  if (!emoji) return; // reacción eliminada
  const user = getUser(m, conn, false);
  if (!user?.autoReact) return;
  const b64 = user.stickers?.[emoji];
  if (!b64) return;
  try {
    const buffer = Buffer.from(b64, 'base64');
    await sendStickerReaction(conn, m.chat, buffer, reaction.key);
  } catch (e) {
    console.error('[sreact] Error en auto-reacción:', e?.message || e);
  }
};

handler.help = [
  'sreact save <emoji>',
  'sreact on / off',
  'sreact list',
  'sreact del <emoji>',
  'sreact <emoji>',
];
handler.tags = ['tools'];
handler.command = ['sreact', 'sreaccion'];

export default handler;

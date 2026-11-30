// plugins/tool-delother.js
// Borrar y editar mensajes ajenos sin ser admin del grupo (bypass de protocolo),
// adaptado de Syllkom/Aethero (rama essentials, plugins/owner/dmsg.plugin.js
// y plugins/owner/editmsg.plugin.js). Solo el owner del bot puede usarlo.
//
// Cómo funciona (igual que en Aethero): se manda un mensaje temporal y luego
// un protocolMessage de edición (type 14) cuyo stanza id es el del mensaje
// objetivo. El cliente aplica la edición sobre ese mensaje: con texto vacío
// se ve como eliminado y con texto se ve como editado. Después se borran los
// temporales con el revoke normal (son propios del bot). Es un hueco del
// protocolo de WhatsApp: hoy funciona, pero WhatsApp lo puede cerrar.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function reactSafe(m, emoji) {
  try {
    if (typeof m.react === 'function') await m.react(emoji);
  } catch {}
}

// Manda el temporal + el protocolMessage de edición contra el objetivo.
// Devuelve los ids de los temporales para limpiarlos después.
async function protocolEdit(conn, chatId, targetId, newText, useGroupStatus) {
  const tempPayload = useGroupStatus
    ? {
      groupStatusMessageV2: {
        message: {
          extendedTextMessage: { text: '', contextInfo: { isGroupStatus: true } },
        },
      },
    }
    : {
      extendedTextMessage: { text: '', contextInfo: { isGroupStatus: true } },
    };
  const tempId = await conn.relayMessage(chatId, tempPayload, {});
  const tempId2 = await conn.relayMessage(chatId, {
    protocolMessage: {
      key: { jid: chatId, remoteJid: chatId, fromMe: true, id: tempId },
      type: 14,
      editedMessage: {
        extendedTextMessage: { text: newText, contextInfo: { isGroupStatus: false } },
      },
    },
  }, { messageId: targetId });
  return [tempId, tempId2];
}

async function cleanupTemps(conn, chatId, ids) {
  await Promise.allSettled(ids.map((id) => conn.sendMessage(chatId, {
    delete: { remoteJid: chatId, id, fromMe: true },
  })));
}

let handler = async (m, { conn, command, text = '', isOwner }) => {
  if (!isOwner) return m.reply('⛔ Solo el *owner* puede usar este comando.');
  const isEdit = command === 'edit' || command === 'editmsg' || command === 'fakemsg';

  const quotedId = m.quoted?.key?.id || m.quoted?.id;
  if (!quotedId) {
    return m.reply(isEdit
      ? '✖ Cita el mensaje que quieres editar.'
      : '✖ Cita el mensaje que quieres eliminar.');
  }

  if (isEdit) {
    const newText = String(text || '').trim();
    if (!newText) return m.reply('✖ Escribe el nuevo texto que reemplazará al mensaje.');
    await reactSafe(m, '⏳');
    try {
      const temps = await protocolEdit(conn, m.chat, quotedId, newText, false);
      await sleep(100);
      await cleanupTemps(conn, m.chat, temps);
      await reactSafe(m, '✅');
    } catch (e) {
      await reactSafe(m, '❌');
      return m.reply(`❌ Error: ${e?.message || e}`);
    }
    return;
  }

  // dmsg / delother / revokemsg: solo en grupos, como en Aethero.
  if (!m.isGroup) return m.reply('✖ Este comando solo funciona en grupos.');
  await reactSafe(m, '⏳');
  try {
    const targets = [quotedId];
    const ownId = m.key?.id;
    if (ownId && ownId !== quotedId) targets.push(ownId);
    const temps = [];
    for (const targetId of targets) {
      // Texto vacío: el cliente lo muestra como mensaje eliminado.
      temps.push(...await protocolEdit(conn, m.chat, targetId, '\0', true));
      await sleep(150);
    }
    await cleanupTemps(conn, m.chat, temps);
    await reactSafe(m, '✅');
  } catch (e) {
    await reactSafe(m, '❌');
    return m.reply(`❌ Error: ${e?.message || e}`);
  }
};

handler.help = [
  'dmsg (citando un mensaje)',
  'delother (citando un mensaje)',
  'edit <nuevo texto> (citando un mensaje)',
];
handler.tags = ['tools'];
handler.command = ['dmsg', 'delother', 'revokemsg', 'edit', 'editmsg', 'fakemsg'];
handler.owner = true;

export default handler;

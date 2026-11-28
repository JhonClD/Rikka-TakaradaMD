// Salud y auto-recuperación de la carpeta de sesión (`RikkaSession`).
//
// Cuando un VPS se apaga bruscamente (p. ej. límite de 8 horas) y pasa horas
// desconectado, la identidad del dispositivo en `creds.json` sigue siendo
// válida, pero los archivos efímeros de Signal (`session-*`, `sender-key-*`,
// `device-list-*`, `tctoken-*`) y el `routingInfo` quedan desfasados o truncados.
// Eso provoca tormentas de `Bad MAC` / `CIPHERTEXT` / `500 badSession` donde el
// bot parece conectado pero no responde a ningún comando aunque se reinicie.
//
// Este módulo limpia únicamente esa caché efímera y repara/respalda `creds.json`
// SIN borrar nunca la vinculación ni el estado de sincronización
// (`creds.json`, `pre-key-*`, `app-state-sync-key-*`, `app-state-sync-version-*`,
// `lid-mapping-*`, `identity-key-*`), evitando tener que eliminar `RikkaSession`.
import fs from 'node:fs';
import { join } from 'node:path';

export const CREDS_FILE = 'creds.json';
export const CREDS_BACKUP_FILE = 'creds.json.bak';

// Si el bot estuvo apagado más de este tiempo, `routingInfo` puede apuntar a un
// borde de WhatsApp antiguo y conviene limpiarlo antes de conectar.
export const STALE_ROUTING_AGE_MS = 30 * 60 * 1000;
// Si estuvo apagado más de este tiempo (típico en VPS con ciclos de 8 h),
// las sesiones Signal / sender-keys de grupos suelen estar desincronizadas y
// conviene purgar solo la caché efímera al arrancar, conservando `creds.json`.
export const DOWNTIME_PURGE_AGE_MS = 3 * 60 * 60 * 1000;

const EPHEMERAL_PREFIXES = [
  'session-',
  'sender-key-',
  'sender-key-memory-',
  'device-list-',
  'tctoken-',
];

/**
 * Determina si un archivo dentro de `RikkaSession/` es caché efímera que
 * Baileys regenera automáticamente (NUNCA coincide con `creds.json`,
 * `pre-key-*`, `app-state-sync-key-*`, `app-state-sync-version-*`,
 * `lid-mapping-*` ni `identity-key-*`).
 */
export function isEphemeralSessionFile(filename) {
  if (typeof filename !== 'string' || !filename) return false;
  if (filename === CREDS_FILE || filename === CREDS_BACKUP_FILE) return false;
  if (filename.startsWith('.corrupt-')) return true;
  if (!filename.endsWith('.json')) return false;
  return EPHEMERAL_PREFIXES.some((prefix) => filename.startsWith(prefix));
}

export function isValidCredsJson(raw) {
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === 'object' && parsed.noiseKey && parsed.signedIdentityKey);
  } catch {
    return false;
  }
}

/**
 * Distingue una sesión realmente vinculada (`registered: true` o `account`
 * firmada tras `pair-success`) de un `creds.json` a medio emparejar creado
 * cuando `requestPairingCode` guardó `creds.me` antes de completar el vínculo.
 */
export function isAuthenticatedCreds(creds) {
  if (!creds || typeof creds !== 'object') return false;
  if (!creds.noiseKey || !creds.signedIdentityKey) return false;
  return Boolean(creds.registered === true || creds.account);
}

/**
 * Comprueba en disco si `authDir` contiene credenciales ya vinculadas (en
 * `creds.json` o en su respaldo `creds.json.bak`). Devuelve `false` cuando la
 * carpeta solo guarda restos de un intento de código de 8 dígitos fallido.
 */
export function hasRegisteredCredentials(authDir) {
  if (!authDir || !fs.existsSync(authDir)) return false;
  for (const filename of [CREDS_FILE, CREDS_BACKUP_FILE]) {
    try {
      const raw = fs.readFileSync(join(authDir, filename), 'utf8');
      if (!isValidCredsJson(raw)) continue;
      if (isAuthenticatedCreds(JSON.parse(raw))) return true;
    } catch {
      // Probar el siguiente candidato.
    }
  }
  return false;
}

/** Edad en ms desde la última modificación de `creds.json`, o 0 si no existe. */
export function getCredsAgeMs(authDir, now = Date.now()) {
  try {
    const stat = fs.statSync(join(authDir, CREDS_FILE));
    return Math.max(0, now - stat.mtimeMs);
  } catch {
    return 0;
  }
}

/**
 * Elimina únicamente los archivos efímeros de Signal/sync dentro de `authDir`
 * para forzar una renegociación limpia sin desvincular la cuenta.
 *
 * @returns {Promise<{ removed: number, kept: number }>}
 */
export async function purgeEphemeralSessionFiles(authDir) {
  let entries;
  try {
    entries = await fs.promises.readdir(authDir);
  } catch {
    return { removed: 0, kept: 0 };
  }

  let removed = 0;
  let kept = 0;
  await Promise.all(
    entries.map(async (name) => {
      if (!isEphemeralSessionFile(name)) {
        kept += 1;
        return;
      }
      try {
        await fs.promises.unlink(join(authDir, name));
        removed += 1;
      } catch {
        // Archivo borrado en paralelo o bloqueado: ignorar.
      }
    }),
  );

  return { removed, kept };
}

/**
 * Repara `authDir` antes de abrir el socket:
 *  1. Restaura `creds.json` desde `creds.json.bak` si quedó truncado/corrupto.
 *  2. Si `cleanUnpaired` está activo y la carpeta solo tiene restos de una
 *     vinculación incompleta (`!registered && !account`), limpia esos archivos
 *     para que Baileys genere claves efímeras limpias al pedir un código nuevo.
 *  3. Ejecuta `repairAuthState` (si se provee) para aislar JSON corruptos.
 *  4. Opcionalmente purga archivos efímeros (tras apagado prolongado o tormenta
 *     de fallos de descifrado / `badSession`).
 */
export async function prepareAuthFolder(
  authDir,
  { repairAuthState, purgeEphemeral = false, cleanUnpaired = false, log = console.log, warn = console.warn } = {},
) {
  const result = { restoredFromBackup: false, cleanedUnpaired: false, quarantined: [], purged: 0 };
  if (!fs.existsSync(authDir)) return result;

  const credsPath = join(authDir, CREDS_FILE);
  const backupPath = join(authDir, CREDS_BACKUP_FILE);

  let credsValid = false;
  try {
    credsValid = isValidCredsJson(await fs.promises.readFile(credsPath, 'utf8'));
  } catch {
    credsValid = false;
  }

  if (!credsValid && fs.existsSync(backupPath)) {
    try {
      const backupRaw = await fs.promises.readFile(backupPath, 'utf8');
      if (isValidCredsJson(backupRaw)) {
        const tmpRestore = `${credsPath}.restore-${process.pid}-${Date.now()}`;
        await fs.promises.writeFile(tmpRestore, backupRaw, { mode: 0o600 });
        await fs.promises.rename(tmpRestore, credsPath);
        result.restoredFromBackup = true;
        log('[Auth] creds.json estaba dañado; restaurado automáticamente desde creds.json.bak.');
      }
    } catch (error) {
      warn('[Auth] No se pudo restaurar creds.json desde respaldo:', error?.message || error);
    }
  }

  if (cleanUnpaired && !hasRegisteredCredentials(authDir)) {
    try {
      const entries = await fs.promises.readdir(authDir);
      if (entries.length > 0) {
        await Promise.all(
          entries.map(async (name) => {
            try {
              await fs.promises.rm(join(authDir, name), { recursive: true, force: true });
            } catch {}
          }),
        );
        result.cleanedUnpaired = true;
        log('[Auth] Sesión previa sin completar vinculación detectada; limpiando estado parcial para generar claves nuevas.');
      }
    } catch (error) {
      warn('[Auth] No se pudo limpiar el estado parcial de sesión:', error?.message || error);
    }
    return result;
  }

  if (typeof repairAuthState === 'function') {
    try {
      const report = await repairAuthState(authDir);
      if (report?.quarantined?.length) {
        result.quarantined = report.quarantined;
        const preview = report.quarantined.slice(0, 5).join(', ');
        log(`[Auth] Sesión reparada: se aislaron ${report.quarantined.length} archivo(s) corrupto(s) (${preview}).`);
      }
    } catch (error) {
      warn('[Auth] No se pudo verificar integridad de sesión:', error?.message || error);
    }
  }

  if (purgeEphemeral) {
    const { removed } = await purgeEphemeralSessionFiles(authDir);
    result.purged = removed;
    if (removed > 0) {
      log(`[Auth] Purgados ${removed} archivo(s) efímeros de Signal/sync (creds.json y pre-keys conservados).`);
    }
  }

  return result;
}

/**
 * Envuelve `saveCreds` para serializar escrituras concurrentes y mantener un
 * respaldo atómico (`creds.json.bak`) inmune a cortes de energía o SIGKILL.
 * Expone `.flush()` para esperar escrituras en vuelo antes de reconectar tras `515`.
 */
export function wrapSafeSaveCreds(rawSaveCreds, authDir) {
  let pending = Promise.resolve();
  const safeSave = () => {
    pending = pending
      .catch(() => {})
      .then(async () => {
        await rawSaveCreds();
        const credsPath = join(authDir, CREDS_FILE);
        const backupPath = join(authDir, CREDS_BACKUP_FILE);
        try {
          const raw = await fs.promises.readFile(credsPath, 'utf8');
          if (!isValidCredsJson(raw)) return;
          const tmpBak = `${backupPath}.tmp-${process.pid}-${Date.now()}`;
          await fs.promises.writeFile(tmpBak, raw, { mode: 0o600 });
          await fs.promises.rename(tmpBak, backupPath);
        } catch {
          // El guardado principal ya tuvo éxito; el respaldo se actualizará en el próximo creds.update.
        }
      });
    return pending;
  };
  safeSave.flush = () => pending.catch(() => {});
  return safeSave;
}

/**
 * Construye el identificador exacto de `sender-key` que usa Baileys en
 * `authState.keys` (`<groupJid>::<signalUser>::<deviceId>`) a partir del
 * `ProtocolAddress.toString()` devuelto por `jidToSignalProtocolAddress`.
 */
export function buildGroupSenderKeyId(groupJid, signalAddressStr) {
  if (typeof groupJid !== 'string' || !groupJid.endsWith('@g.us')) return null;
  if (typeof signalAddressStr !== 'string' || !signalAddressStr.includes('.')) return null;
  const dotIdx = signalAddressStr.lastIndexOf('.');
  const senderId = signalAddressStr.slice(0, dotIdx);
  const deviceId = signalAddressStr.slice(dotIdx + 1) || '0';
  if (!senderId) return null;
  return `${groupJid}::${senderId}::${deviceId}`;
}

/**
 * Filtra fallos de descifrado que NO implican ninguna sesión rota ni requieren acción:
 *  - estados (`status@broadcast`) y canales (`@newsletter`) que expiran solos,
 *  - placeholders sin payload (`Message absent from node`), que Baileys reintenta aparte,
 *  - contadores ya consumidos / duplicados de red (`Key used already or never filled`,
 *    `Received message with old counter`, `No sender message key found for iteration`),
 *    que ocurren cuando WhatsApp reentrega una stanza ya descifrada.
 */
export function isIgnorableDecryptFailure(info) {
  const remoteJid = String(info?.remoteJid || '');
  if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@newsletter')) {
    return true;
  }
  const errorMessage = String(info?.errorMessage || '');
  if (errorMessage === 'Message absent from node') return true;
  if (/key used already or never filled|received message with old counter|no sender message key found for iteration/i.test(errorMessage)) {
    return true;
  }
  return false;
}

/**
 * Detecta ausencias normales de sesión o de `sender-key` de grupo:
 *  - `No session found to decrypt message` / `No SenderKeyRecord found`: un miembro
 *    habló en un grupo antes de que recibiéramos su `senderKeyDistributionMessage`.
 *  - `No session record` / `No sessions available` / `No open session`: mensaje 1-a-1
 *    sin sesión previa.
 *
 * En TODOS estos casos Baileys ya envía `<receipt type="retry">` automáticamente
 * para que el remitente adjunte su `senderKeyDistributionMessage` o bundle PreKey.
 * Borrar la sesión 1-a-1 del remitente (especialmente su `@lid`) o purgar
 * `RikkaSession` es contraproducente porque destruye sesiones sanas y provoca
 * tormentas de descifrado en cadena.
 */
export function isRoutineMissingSessionError(info) {
  const msg = String(info?.errorMessage || '');
  return /no session found to decrypt message|no senderkeyrecord found|no session record|no sessions available|no open session/i.test(msg);
}

/**
 * Detecta errores reales de PreKey faltante/inválida en un `pkmsg` entrante.
 * NOTA: `Key used already or never filled` es un `MessageCounterError` de
 * ratchet duplicado, NO un error de PreKey.
 */
export function isPreKeyDecryptError(info) {
  const msg = String(info?.errorMessage || '');
  if (/key used already or never filled/i.test(msg)) return false;
  if (/\bpre[-_\s]?key\b/i.test(msg)) return true;
  return Boolean(info?.isPreKeyError && !msg);
}

/**
 * Detecta un `sender-key` de grupo realmente corrupto en disco (firma o cifrado
 * inválido en `GroupCipher`, distinto de la simple ausencia inicial de llave).
 */
export function isCorruptGroupSenderKeyError(info) {
  const remoteJid = String(info?.remoteJid || '');
  if (!remoteJid.endsWith('@g.us')) return false;
  const msg = String(info?.errorMessage || '');
  return /invalidmessageexception|invalid signature/i.test(msg);
}

/**
 * Detecta una sesión Signal 1-a-1 realmente desincronizada (`Bad MAC`,
 * `No matching sessions found for message`, etc.).
 */
export function isCorruptPeerSessionError(info) {
  const msg = String(info?.errorMessage || '');
  if (/bad mac|no matching sessions found|bad signature|corrupt/i.test(msg)) return true;
  const remoteJid = String(info?.remoteJid || '');
  if (!remoteJid.endsWith('@g.us') && /invalidmessageexception/i.test(msg)) return true;
  return false;
}

export function isResettablePeerJid(jid) {
  if (typeof jid !== 'string' || !jid || !jid.includes('@')) return false;
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return false;
  return true;
}

function pruneTimestampMap(map, windowMs, now, maxEntries = 300) {
  if (map.size <= maxEntries) return;
  for (const [k, v] of map) {
    if (!v.length || now - v[v.length - 1] > windowMs) map.delete(k);
  }
}

/**
 * Rastrea fallos de descifrado (`messages.decrypt-failed`) en una ventana
 * deslizante distinguiendo entre:
 *  - ausencias normales de `sender-key`/sesión (Baileys las repara vía retry receipt),
 *  - errores reales de PreKey (`uploadPreKeys`),
 *  - corrupción real de un `sender-key` de grupo (`shouldResetGroupSenderKey`),
 *  - corrupción real de una sesión 1-a-1 (`shouldResetPeer`).
 *
 * `enableGlobalPurge` está desactivado por defecto: tumbar el socket y borrar
 * todos los `sender-key-*` / `session-*` cuando varios usuarios hablan en grupos
 * destruye las llaves de todos los demás grupos y genera tormentas perpetuas.
 */
export function createDecryptFailureMonitor({
  windowMs = 90_000,
  peerThreshold = 3,
  groupSenderThreshold = 3,
  missingSessionLogThreshold = 3,
  globalThreshold = 20,
  purgeCooldownMs = 30 * 60 * 1000,
  preKeyCooldownMs = 5 * 60 * 1000,
  enableGlobalPurge = false,
} = {}) {
  const peerEvents = new Map();
  const groupSenderEvents = new Map();
  const missingSessionEvents = new Map();
  let globalCorruptEvents = [];
  let lastPurgeAt = 0;
  let lastPreKeyUploadAt = 0;

  return {
    record(
      { peerJid = '', remoteJid = '', errorMessage = '', isPreKeyError = false } = {},
      now = Date.now(),
    ) {
      const info = { peerJid, remoteJid, errorMessage, isPreKeyError };
      const routineMissingSession = isRoutineMissingSessionError(info);
      const realPreKeyError = !routineMissingSession && isPreKeyDecryptError(info);
      const corruptGroupSenderKey = !routineMissingSession && isCorruptGroupSenderKeyError(info);
      const corruptPeerSession = !routineMissingSession
        && !corruptGroupSenderKey
        && (isCorruptPeerSessionError(info) || !errorMessage);

      const shouldUploadPreKeys = realPreKeyError && (now - lastPreKeyUploadAt >= preKeyCooldownMs);
      if (shouldUploadPreKeys) lastPreKeyUploadAt = now;

      // Ausencia inicial de sesión / sender-key: Baileys ya pidió retry con llaves.
      // No tocar sesiones 1-a-1 ni inflar contadores de corrupción; avisar en log
      // solo si el mismo remitente sigue sin recuperarse tras varios intentos.
      if (routineMissingSession) {
        const missKey = `${remoteJid || 'chat'}|${peerJid || 'unknown'}`;
        const list = (missingSessionEvents.get(missKey) || []).filter((ts) => now - ts <= windowMs);
        list.push(now);
        missingSessionEvents.set(missKey, list);
        pruneTimestampMap(missingSessionEvents, windowMs, now);
        return {
          globalCount: globalCorruptEvents.length,
          peerCount: 0,
          missingSessionCount: list.length,
          routineMissingSession: true,
          shouldLog: list.length >= missingSessionLogThreshold,
          shouldUploadPreKeys: false,
          shouldResetPeer: false,
          shouldResetGroupSenderKey: false,
          shouldPurgeAndReconnect: false,
        };
      }

      if (corruptPeerSession || corruptGroupSenderKey) {
        globalCorruptEvents = globalCorruptEvents.filter((ts) => now - ts <= windowMs);
        globalCorruptEvents.push(now);
      }

      let groupSenderCount = 0;
      if (corruptGroupSenderKey && remoteJid && peerJid) {
        const groupKey = `${remoteJid}|${peerJid}`;
        const list = (groupSenderEvents.get(groupKey) || []).filter((ts) => now - ts <= windowMs);
        list.push(now);
        groupSenderEvents.set(groupKey, list);
        groupSenderCount = list.length;
        pruneTimestampMap(groupSenderEvents, windowMs, now);
      }

      let peerCount = 0;
      if (corruptPeerSession && peerJid) {
        const list = (peerEvents.get(peerJid) || []).filter((ts) => now - ts <= windowMs);
        list.push(now);
        peerEvents.set(peerJid, list);
        peerCount = list.length;
        pruneTimestampMap(peerEvents, windowMs, now);
      }

      const shouldPurgeAndReconnect = Boolean(enableGlobalPurge)
        && globalCorruptEvents.length >= globalThreshold
        && (now - lastPurgeAt >= purgeCooldownMs);
      if (shouldPurgeAndReconnect) {
        lastPurgeAt = now;
        globalCorruptEvents = [];
        peerEvents.clear();
        groupSenderEvents.clear();
      }

      const shouldResetGroupSenderKey = !shouldPurgeAndReconnect
        && corruptGroupSenderKey
        && groupSenderCount >= groupSenderThreshold;
      if (shouldResetGroupSenderKey) {
        groupSenderEvents.delete(`${remoteJid}|${peerJid}`);
      }

      const shouldResetPeer = !shouldPurgeAndReconnect
        && corruptPeerSession
        && Boolean(peerJid)
        && peerCount >= peerThreshold;
      if (shouldResetPeer) {
        peerEvents.delete(peerJid);
      }

      return {
        globalCount: globalCorruptEvents.length,
        peerCount,
        missingSessionCount: 0,
        routineMissingSession: false,
        shouldLog: true,
        shouldUploadPreKeys,
        shouldResetPeer,
        shouldResetGroupSenderKey,
        shouldPurgeAndReconnect,
      };
    },
    reset() {
      peerEvents.clear();
      groupSenderEvents.clear();
      missingSessionEvents.clear();
      globalCorruptEvents = [];
    },
  };
}

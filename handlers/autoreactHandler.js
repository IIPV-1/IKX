// handlers/autoreactHandler.js
import fs from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DATA_DIR = join(__dirname, '..', 'data');
const STATE_FILE = join(DATA_DIR, 'autoreact.json');

console.log('[autoreactHandler] Cargado — AutoReact Ultra Rápido (<50ms) + Persistente PN/LID');

const groupAutoReact = new Map();
const subjectCache = new Map();
const reactedMessageIds = new Set();

const AR_COMMANDS = ['ar', 'arall', 'aroff', 'arout'];
const IGNORED_OWNER_COMMANDS = ['onov', 'offov', 'status', 'estado', 'toimg', 'modulos', 'aron'];

let saveTimer = null;

loadStateFromDisk();

export async function handleAutoReact(message, sock, config) {
    try {
        const { key, message: msg } = message;
        if (!msg || !key?.remoteJid) return;

        const jid = key.remoteJid;
        const fromMe = Boolean(key.fromMe);
        const prefix = config.bot.prefix?.toggle || '.';
        const text = extractMessageText(msg);

        // ────────────────────────────────────────────────
        // 1. Comandos de control (solo mensajes propios)
        // ────────────────────────────────────────────────
        if (fromMe && text.startsWith(prefix)) {
            const withoutPrefix = text.slice(prefix.length).trim();
            const [rawCmd, ...restParts] = withoutPrefix.split(/\s+/);
            const cmd = (rawCmd || '').toLowerCase();
            const rawArg = restParts.join(' ').trim();

            if (IGNORED_OWNER_COMMANDS.includes(cmd)) {
                return;
            }

            if (AR_COMMANDS.includes(cmd)) {
                const ownerJid = resolveOwnerJid(sock, config);

                if (!jid.endsWith('@g.us')) {
                    if (ownerJid) {
                        sock.sendMessage(ownerJid, {
                            text: `⚠️ El comando *${prefix}${cmd}* debe enviarse dentro del grupo donde quieres configurar la auto-reacción.`
                        }).catch(() => {});
                    }
                    return;
                }

                const defaultEmoji = config.bot.autoreact?.defaultEmoji || '😂';
                const state = getOrCreateGroupState(jid, defaultEmoji);
                const mentionedJids = extractMentions(msg);

                // ── .ar <emoji>  O  .ar @mencion <emoji> ─────────────────
                if (cmd === 'ar') {
                    // CASO A: .ar @mencion <emoji>
                    if (mentionedJids.length > 0) {
                        const cleanEmojiArg = stripMentionsFromText(rawArg);
                        const parsedEmoji = parseEmojiInput(cleanEmojiArg);

                        if (!parsedEmoji) {
                            if (ownerJid) {
                                sock.sendMessage(ownerJid, {
                                    text:
                                        `❌ Debes poner un emoji válido después de la mención.\n` +
                                        `Ejemplo: *${prefix}ar @usuario 😂*`
                                }).catch(() => {});
                            }
                            return;
                        }

                        const addedTags = [];
                        for (const targetJid of mentionedJids) {
                            const normId = normalizeUserId(targetJid);
                            if (!normId) continue;
                            state.targets.set(normId, {
                                jid: targetJid,
                                emoji: parsedEmoji
                            });
                            addedTags.push(`@${normId}`);
                        }

                        scheduleSaveToDisk();
                        const groupName = await getGroupSubjectFast(sock, jid);
                        console.log(`[autoreact] Target activo en ${groupName}: ${addedTags.join(', ')} → ${parsedEmoji}`);

                        if (ownerJid) {
                            sock.sendMessage(ownerJid, {
                                text:
                                    `🎯 *AUTOREACT INDIVIDUAL ACTIVADO*\n\n` +
                                    `Grupo: *${groupName}*\n` +
                                    `Usuario(s): ${addedTags.join(', ')}\n` +
                                    `Emoji: ${parsedEmoji}\n\n` +
                                    `Usa *${prefix}arout @usuario* en el grupo para quitarlo.`,
                                mentions: mentionedJids
                            }).catch(() => {});
                        }
                        return;
                    }

                    // CASO B: .ar sin argumentos (mostrar estado completo)
                    if (!rawArg) {
                        if (ownerJid) {
                            const groupName = await getGroupSubjectFast(sock, jid);
                            const targetLines = Array.from(state.targets.values())
                                .map(t => `• @${normalizeUserId(t.jid)} → ${t.emoji}`)
                                .join('\n');
                            const targetMentions = Array.from(state.targets.values()).map(t => t.jid);

                            sock.sendMessage(ownerJid, {
                                text:
                                    `ℹ️ *ESTADO AUTOREACT*\n\n` +
                                    `Grupo: *${groupName}*\n` +
                                    `Modo Todos (.arall): ${state.allActive ? '🟢 ACTIVADO' : '🔴 DESACTIVADO'} (${state.allEmoji})\n` +
                                    `Usuarios específicos (${state.targets.size}):\n` +
                                    `${targetLines || '• Ninguno'}\n\n` +
                                    `Comandos:\n` +
                                    `• *${prefix}ar 😂* → cambia emoji global\n` +
                                    `• *${prefix}arall* → activa para todo el grupo\n` +
                                    `• *${prefix}aroff* → apaga modo global\n` +
                                    `• *${prefix}ar @usuario 😂* → activa solo a esa persona\n` +
                                    `• *${prefix}arout @usuario* → quita a esa persona`,
                                mentions: targetMentions
                            }).catch(() => {});
                        }
                        return;
                    }

                    // CASO C: .ar <emoji> (configura emoji global del grupo)
                    const parsedEmoji = parseEmojiInput(rawArg);
                    if (!parsedEmoji) {
                        if (ownerJid) {
                            sock.sendMessage(ownerJid, {
                                text:
                                    `❌ Emoji o código inválido: "${rawArg}".\n` +
                                    `Ejemplos válidos: *${prefix}ar 😂*, *${prefix}ar U+1F602*, *${prefix}ar @usuario 😂*`
                            }).catch(() => {});
                        }
                        return;
                    }

                    state.allEmoji = parsedEmoji;
                    scheduleSaveToDisk();
                    const groupName = await getGroupSubjectFast(sock, jid);
                    console.log(`[autoreact] Emoji global fijado en ${groupName} → ${parsedEmoji}`);

                    if (ownerJid) {
                        sock.sendMessage(ownerJid, {
                            text:
                                `🎭 *EMOJI GLOBAL CONFIGURADO*\n\n` +
                                `Grupo: *${groupName}*\n` +
                                `Emoji: ${state.allEmoji}\n` +
                                `Estado global: ${state.allActive ? '🟢 ACTIVADO' : `🔴 DESACTIVADO (envía *${prefix}arall* para activar a todos)`}`
                        }).catch(() => {});
                    }
                    return;
                }

                // ── .arall [emoji opcional] ──────────────────────────────
                if (cmd === 'arall') {
                    if (rawArg) {
                        const parsedEmoji = parseEmojiInput(rawArg);
                        if (!parsedEmoji) {
                            if (ownerJid) {
                                sock.sendMessage(ownerJid, {
                                    text: `❌ Emoji inválido: "${rawArg}". Usa *${prefix}arall* o *${prefix}arall 😂*.`
                                }).catch(() => {});
                            }
                            return;
                        }
                        state.allEmoji = parsedEmoji;
                    }

                    // Activar en RAM al instante (0ms) antes de cualquier I/O
                    state.allActive = true;
                    scheduleSaveToDisk();

                    const groupName = await getGroupSubjectFast(sock, jid);
                    console.log(`[autoreact] MODO TODOS ACTIVADO en ${groupName} → ${state.allEmoji}`);

                    if (ownerJid) {
                        sock.sendMessage(ownerJid, {
                            text:
                                `🟢 *AUTOREACT GLOBAL ACTIVADO (.arall)*\n\n` +
                                `Grupo: *${groupName}*\n` +
                                `Emoji activo: ${state.allEmoji}`
                        }).catch(() => {});
                    }
                    return;
                }

                // ── .aroff (apaga modo global .arall) ────────────────────
                if (cmd === 'aroff') {
                    state.allActive = false;
                    scheduleSaveToDisk();

                    const groupName = await getGroupSubjectFast(sock, jid);
                    console.log(`[autoreact] MODO TODOS DESACTIVADO en ${groupName}`);

                    if (ownerJid) {
                        const extraNote = state.targets.size > 0
                            ? `\n\n📌 Nota: Siguen activos ${state.targets.size} usuario(s) individual(es). Usa *${prefix}arout* para quitarlos.`
                            : '';

                        sock.sendMessage(ownerJid, {
                            text:
                                `🔴 *AUTOREACT GLOBAL DESACTIVADO*\n\n` +
                                `Grupo: *${groupName}*${extraNote}`
                        }).catch(() => {});
                    }
                    return;
                }

                // ── .arout [@mencion] ────────────────────────────────────
                if (cmd === 'arout') {
                    if (mentionedJids.length > 0) {
                        const removed = [];
                        for (const targetJid of mentionedJids) {
                            const normId = normalizeUserId(targetJid);
                            if (normId && state.targets.delete(normId)) {
                                removed.push(`@${normId}`);
                            }
                        }

                        scheduleSaveToDisk();
                        const groupName = await getGroupSubjectFast(sock, jid);

                        if (ownerJid) {
                            sock.sendMessage(ownerJid, {
                                text: removed.length > 0
                                    ? `🗑️ *USUARIO(S) QUITADO(S) DE AUTOREACT*\n\nGrupo: *${groupName}*\nQuitados: ${removed.join(', ')}`
                                    : `ℹ️ Ese usuario no estaba en la lista de auto-reacción de *${groupName}*.`,
                                mentions: mentionedJids
                            }).catch(() => {});
                        }
                        return;
                    }

                    const count = state.targets.size;
                    state.targets.clear();
                    scheduleSaveToDisk();
                    const groupName = await getGroupSubjectFast(sock, jid);

                    if (ownerJid) {
                        sock.sendMessage(ownerJid, {
                            text: count > 0
                                ? `🧹 *LISTA INDIVIDUAL LIMPIADA*\n\nGrupo: *${groupName}*\nSe quitaron ${count} usuario(s).`
                                : `ℹ️ No había usuarios individuales activos en *${groupName}*.`
                        }).catch(() => {});
                    }
                    return;
                }
            }
        }

        // ────────────────────────────────────────────────
        // 2. Ejecución ultrarrápida de auto-reacción (0ms bloqueo)
        // ────────────────────────────────────────────────
        if (!jid.endsWith('@g.us')) return;

        const state = groupAutoReact.get(jid);
        if (!state) return;
        if (!state.allActive && state.targets.size === 0) return;

        if (!isReactableMessage(msg)) return;

        // Evitar duplicados si WhatsApp reenvía el upsert
        if (key.id) {
            if (reactedMessageIds.has(key.id)) return;
            reactedMessageIds.add(key.id);
            if (reactedMessageIds.size > 400) {
                const first = reactedMessageIds.values().next().value;
                reactedMessageIds.delete(first);
            }
        }

        let emojiToReact = null;

        // Prioridad 1: Usuario específico (.ar @mencion emoji)
        if (state.targets.size > 0) {
            const candidateIds = [
                normalizeUserId(key.participant),
                normalizeUserId(key.participantAlt),
                fromMe ? normalizeUserId(sock?.user?.id) : null,
                fromMe ? normalizeUserId(sock?.user?.lid) : null
            ].filter(Boolean);

            for (const id of candidateIds) {
                if (state.targets.has(id)) {
                    emojiToReact = state.targets.get(id).emoji;
                    break;
                }
            }
        }

        // Prioridad 2: Modo global (.arall)
        if (!emojiToReact && state.allActive) {
            emojiToReact = state.allEmoji;
        }

        if (!emojiToReact) return;

        const reactionKey = {
            remoteJid: jid,
            fromMe,
            id: key.id
        };

        if (key.participant) {
            reactionKey.participant = key.participant;
        }

        // Disparo inmediato sin await bloqueante
        sock.sendMessage(jid, {
            react: {
                text: emojiToReact,
                key: reactionKey
            }
        }).catch((err) => {
            console.error('[autoreactHandler] Error enviando reacción:', err.message);
        });
    } catch (err) {
        console.error('[autoreactHandler] Error:', err.message);
    }
}

// ── Persistencia asíncrona en disco (no bloquea el event loop) ──

function loadStateFromDisk() {
    try {
        if (!fs.existsSync(STATE_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        for (const [groupJid, data] of Object.entries(raw || {})) {
            const targetsMap = new Map();
            if (Array.isArray(data.targets)) {
                for (const [k, v] of data.targets) {
                    targetsMap.set(k, v);
                }
            }
            groupAutoReact.set(groupJid, {
                allActive: Boolean(data.allActive),
                allEmoji: data.allEmoji || '😂',
                targets: targetsMap
            });
        }
    } catch (err) {
        console.warn('[autoreactHandler] No se pudo cargar estado previo:', err.message);
    }
}

function scheduleSaveToDisk() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
        saveTimer = null;
        try {
            await fs.promises.mkdir(DATA_DIR, { recursive: true });
            const serialized = {};
            for (const [groupJid, state] of groupAutoReact.entries()) {
                serialized[groupJid] = {
                    allActive: state.allActive,
                    allEmoji: state.allEmoji,
                    targets: Array.from(state.targets.entries())
                };
            }
            await fs.promises.writeFile(STATE_FILE, JSON.stringify(serialized, null, 2), 'utf8');
        } catch (err) {
            console.warn('[autoreactHandler] No se pudo guardar estado:', err.message);
        }
    }, 300);
}

// ── Helpers ────────────────────────────────────────────────

function getOrCreateGroupState(groupJid, defaultEmoji) {
    if (!groupAutoReact.has(groupJid)) {
        groupAutoReact.set(groupJid, {
            allActive: false,
            allEmoji: defaultEmoji,
            targets: new Map()
        });
    }
    return groupAutoReact.get(groupJid);
}

function extractMentions(msg) {
    const inner = msg?.ephemeralMessage?.message || msg;
    const ctx =
        inner?.extendedTextMessage?.contextInfo ||
        inner?.imageMessage?.contextInfo ||
        inner?.videoMessage?.contextInfo;
    const list = ctx?.mentionedJid;
    return Array.isArray(list) ? list : [];
}

function stripMentionsFromText(text) {
    return String(text || '')
        .replace(/@\d+/g, '')
        .trim();
}

function normalizeUserId(jid) {
    if (!jid) return null;
    const base = String(jid).split(':')[0].split('@')[0].replace(/\D/g, '');
    return base || null;
}

function resolveOwnerJid(sock, config) {
    const configured = config?.bot?.owner;
    if (configured && configured !== 'number@s.whatsapp.net') {
        return configured;
    }
    const rawId = sock?.user?.id;
    if (!rawId) return null;
    const phone = rawId.split(':')[0].split('@')[0];
    return phone ? `${phone}@s.whatsapp.net` : null;
}

async function getGroupSubjectFast(sock, groupJid) {
    const cached = subjectCache.get(groupJid);
    if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
        return cached.name;
    }
    try {
        const meta = await sock.groupMetadata(groupJid);
        const name = meta?.subject || groupJid;
        subjectCache.set(groupJid, { name, ts: Date.now() });
        return name;
    } catch {
        return groupJid;
    }
}

function extractMessageText(msg) {
    const inner = msg?.ephemeralMessage?.message || msg;
    if (inner?.conversation) return inner.conversation.trim();
    if (inner?.extendedTextMessage?.text) return inner.extendedTextMessage.text.trim();
    if (inner?.imageMessage?.caption) return inner.imageMessage.caption.trim();
    if (inner?.videoMessage?.caption) return inner.videoMessage.caption.trim();
    return '';
}

function isReactableMessage(msg) {
    const inner = msg?.ephemeralMessage?.message || msg;
    if (!inner) return false;

    if (
        inner.protocolMessage ||
        inner.reactionMessage ||
        inner.pollUpdateMessage ||
        inner.keepInChatMessage
    ) {
        return false;
    }

    const keys = Object.keys(inner).filter(
        k => k !== 'senderKeyDistributionMessage' && k !== 'messageContextInfo'
    );
    return keys.length > 0;
}

function isValidEmojiChar(str) {
    return /[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{1F1E6}-\u{1F1FF}]/u.test(str);
}

function parseEmojiInput(raw) {
    const clean = String(raw || '').trim();
    if (!clean) return null;

    const braceMatch = clean.match(/^\\?u\{([0-9a-fA-F]{1,6})\}$/i);
    if (braceMatch) {
        const cp = parseInt(braceMatch[1], 16);
        if (cp >= 0x1f00 && cp <= 0x10ffff) {
            const char = String.fromCodePoint(cp);
            return isValidEmojiChar(char) ? char : null;
        }
        return null;
    }

    const surrogateMatch = clean.match(/^\\u([0-9a-fA-F]{4})\\u([0-9a-fA-F]{4})$/i);
    if (surrogateMatch) {
        const char = String.fromCharCode(
            parseInt(surrogateMatch[1], 16),
            parseInt(surrogateMatch[2], 16)
        );
        return isValidEmojiChar(char) ? char : null;
    }

    const hexMatch = clean.match(/^(?:U\+|0x)?([0-9a-fA-F]{4,6})$/i);
    if (hexMatch) {
        const hexPart = hexMatch[1];
        const hasExplicitPrefix = /^(?:U\+|0x)/i.test(clean);
        if (!hasExplicitPrefix && !/\d/.test(hexPart)) {
            return null;
        }
        const cp = parseInt(hexPart, 16);
        if (cp >= 0x1f00 && cp <= 0x10ffff) {
            const char = String.fromCodePoint(cp);
            return isValidEmojiChar(char) ? char : null;
        }
        return null;
    }

    const segmenter = new Intl.Segmenter('es', { granularity: 'grapheme' });
    const firstSegment = segmenter.segment(clean)[Symbol.iterator]().next().value?.segment;
    if (!firstSegment) return null;

    return isValidEmojiChar(firstSegment) ? firstSegment : null;
}

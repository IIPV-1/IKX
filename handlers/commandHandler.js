// handlers/commandHandler.js
const soloAdminsGroups = new Set();
const mutedUsers = new Map();

function normalizeId(jid) {
    if (!jid) return null;
    return String(jid).split(':')[0].split('@')[0].replace(/\D/g, '') || null;
}

function findParticipant(participants, ...candidateJids) {
    const norms = candidateJids.map(normalizeId).filter(Boolean);
    if (!norms.length) return null;

    return participants.find((p) => {
        const pIds = [
            normalizeId(p.id),
            normalizeId(p.lid),
            normalizeId(p.phoneNumber)
        ].filter(Boolean);
        return norms.some((id) => pIds.includes(id));
    }) || null;
}

function extractText(msg) {
    const inner = msg?.ephemeralMessage?.message || msg;
    return (
        inner?.conversation ||
        inner?.extendedTextMessage?.text ||
        inner?.imageMessage?.caption ||
        inner?.videoMessage?.caption ||
        ''
    ).trim();
}

export async function handleCommands(message, sock, config) {
    const { key, message: msg } = message;
    if (!msg || !key?.remoteJid) return;

    const jid = key.remoteJid;
    const fromMe = Boolean(key.fromMe);

    // Ignorar comandos en chats privados
    if (!jid.endsWith('@g.us')) return;

    // 1. MUTE FLASH (.m): intercepta y borra usando IDs normalizados (PN o LID)
    const groupMutes = mutedUsers.get(jid);
    if (groupMutes && groupMutes.size > 0 && !fromMe) {
        const senderNorms = [
            normalizeId(key.participant),
            normalizeId(key.participantAlt)
        ].filter(Boolean);

        if (senderNorms.some((id) => groupMutes.has(id))) {
            try {
                await sock.sendMessage(jid, { delete: key });
            } catch (e) {
                console.error('[MuteFlash] Error al borrar mensaje:', e.message);
            }
            return;
        }
    }

    // Procesamiento del comando...
    const text = extractText(msg);
    const prefix = config?.bot?.prefix?.toggle || '.';
    if (!text.startsWith(prefix)) return;

    const args = text.slice(prefix.length).trim().split(/\s+/);
    const cmd = (args.shift() || '').toLowerCase();

    const validCommands = ['soloreys', 'soyrey', 'kick', 'add', 'm', 'um'];
    if (!validCommands.includes(cmd)) return;
    
    // 🔥 AUTO-DESTRUCCIÓN: Borramos el comando al instante para no dejar rastro
    try {
        await sock.sendMessage(jid, { delete: key });
    } catch (e) {
        console.log('[commandHandler] No se pudo borrar el comando del chat');
    }

    try {
        const groupMeta = await sock.groupMetadata(jid);
        const participants = groupMeta?.participants || [];
        const groupName = groupMeta?.subject || 'el grupo';

        // 2. Resolución real de permisos
        const ownerRaw = config?.bot?.owner || config?.ownerNumber;
        const ownerNorm = normalizeId(ownerRaw);
        const botNorm = normalizeId(sock.user?.id);

        const ownerJid = ownerNorm
            ? `${ownerNorm}@s.whatsapp.net`
            : `${botNorm}@s.whatsapp.net`;

        const senderCandidates = [key.participant, key.participantAlt].filter(Boolean);
        if (fromMe) {
            senderCandidates.push(sock.user?.id, sock.user?.lid);
        }

        const senderParticipant = findParticipant(participants, ...senderCandidates);
        const botParticipant = findParticipant(participants, sock.user?.id, sock.user?.lid);

        const isSenderAdmin = senderParticipant?.admin === 'admin' || senderParticipant?.admin === 'superadmin';
        const isBotAdmin = botParticipant?.admin === 'admin' || botParticipant?.admin === 'superadmin';
        const isOwner = Boolean(ownerNorm && senderCandidates.map(normalizeId).includes(ownerNorm));
        
        // 🔥 VALIDACIÓN CRÍTICA: ¿El que envió el comando tiene poder?
        const hasAdminPower = isSenderAdmin || isOwner || fromMe;

        // Si NO tiene poder, cortamos la ejecución en seco y en SILENCIO ABSOLUTO.
        if (!hasAdminPower) return; 

        // Chat privado 1:1 donde llegarán todas las confirmaciones (nunca al grupo)
        const privateChatJid = fromMe
            ? ownerJid
            : (senderParticipant?.phoneNumber
                ? `${normalizeId(senderParticipant.phoneNumber)}@s.whatsapp.net`
                : (key.participantAlt || key.participant));

        // 3. Resolución del usuario objetivo
        const innerMsg = msg?.ephemeralMessage?.message || msg;
        const ctx =
            innerMsg?.extendedTextMessage?.contextInfo ||
            innerMsg?.imageMessage?.contextInfo ||
            innerMsg?.videoMessage?.contextInfo ||
            innerMsg?.stickerMessage?.contextInfo ||
            innerMsg?.audioMessage?.contextInfo ||
            innerMsg?.documentMessage?.contextInfo;

        const rawTarget = ctx?.mentionedJid?.[0] || ctx?.participant;
        const targetParticipant = rawTarget ? findParticipant(participants, rawTarget) : null;
        const targetJid = targetParticipant?.id || rawTarget;
        const targetNorm = normalizeId(targetParticipant?.phoneNumber || targetParticipant?.id || rawTarget);

        switch (cmd) {
            case 'soloreys':
            case 'soyrey': {
                const action = args[0]?.toLowerCase();
                if (action === 'on') {
                    soloAdminsGroups.add(jid);
                    await sock.sendMessage(privateChatJid, {
                        text: `👑 *MODO SOLO REYS ACTIVADO*\nGrupo: *${groupName}*`
                    });
                } else if (action === 'off') {
                    soloAdminsGroups.delete(jid);
                    await sock.sendMessage(privateChatJid, {
                        text: `🌐 *MODO SOLO REYS DESACTIVADO*\nGrupo: *${groupName}*`
                    });
                } else {
                    await sock.sendMessage(privateChatJid, {
                        text: `Uso en grupo: *${prefix}${cmd} on/off*`
                    });
                }
                break;
            }

            case 'kick': {
                if (!isBotAdmin) {
                    await sock.sendMessage(privateChatJid, {
                        text: `❌ El bot no tiene rango de administrador en *${groupName}*.`
                    });
                    return;
                }
                if (!targetJid) {
                    await sock.sendMessage(privateChatJid, {
                        text: '❌ Menciona (@usuario) o responde al mensaje de quien deseas expulsar.'
                    });
                    return;
                }
                
                // 🤡 MODO TROLL SUPREMO: El cazador resulta cazado.
                if (targetNorm === botNorm) {
                    const senderToKick = key.participant || key.remoteJid;
                    const senderNormCheck = normalizeId(senderToKick);
                    
                    // Inmunidad al dueño del bot y al creador del grupo (superadmin)
                    if (senderNormCheck === ownerNorm || senderParticipant?.admin === 'superadmin') {
                        await sock.sendMessage(privateChatJid, {
                            text: '⚠️ Casi te expulso por intentar sacarme, pero te salvas porque eres el dueño/creador.'
                        });
                        return;
                    }

                    // Expulsar al admin que intentó expulsar al bot
                    await sock.groupParticipantsUpdate(jid, [senderToKick], 'remove');
                    await sock.sendMessage(privateChatJid, {
                        text: `🤡 ¿Intentaste expulsarme de *${groupName}*? Carta de reversa de UNO. El expulsado fuiste tú.`
                    });
                    return;
                }

                // Protecciones normales
                if (targetParticipant?.admin === 'superadmin' || targetNorm === ownerNorm) {
                    await sock.sendMessage(privateChatJid, {
                        text: '⚠️ No se puede expulsar al creador del grupo ni al owner.'
                    });
                    return;
                }

                await sock.groupParticipantsUpdate(jid, [targetJid], 'remove');
                await sock.sendMessage(privateChatJid, {
                    text: `👋 Usuario expulsado silenciosamente de *${groupName}*.`
                });
                break;
            }

            case 'add': {
                if (!isBotAdmin) {
                    await sock.sendMessage(privateChatJid, {
                        text: `❌ El bot no tiene rango de administrador en *${groupName}*.`
                    });
                    return;
                }
                const digits = args.join('').replace(/\D/g, '');
                if (digits.length < 8 || digits.length > 15) {
                    await sock.sendMessage(privateChatJid, {
                        text: `❌ Número inválido. Ejemplo: *${prefix}add 593999999999*`
                    });
                    return;
                }

                const numJid = `${digits}@s.whatsapp.net`;
                const [waCheck] = await sock.onWhatsApp(numJid).catch(() => []);
                if (!waCheck?.exists) {
                    await sock.sendMessage(privateChatJid, {
                        text: `❌ El número +${digits} no está registrado en WhatsApp.`
                    });
                    return;
                }

                const res = await sock.groupParticipantsUpdate(jid, [waCheck.jid || numJid], 'add');
                const status = String(res?.[0]?.status || '200');

                if (status === '200') {
                    await sock.sendMessage(privateChatJid, {
                        text: `✅ +${digits} añadido silenciosamente a *${groupName}*.`
                    });
                } else if (status === '403' || status === '408') {
                    const code = await sock.groupInviteCode(jid);
                    await sock.sendMessage(waCheck.jid || numJid, {
                        text: `📩 *Invitación a ${groupName}*\n\nÚnete mediante este enlace:\nhttps://chat.whatsapp.com/${code}`
                    });
                    await sock.sendMessage(privateChatJid, {
                        text: `📩 +${digits} tiene privacidad activa. Se le envió el enlace al privado.`
                    });
                }
                break;
            }

            case 'm': {
                if (!isBotAdmin) {
                    await sock.sendMessage(privateChatJid, {
                        text: `❌ El bot necesita ser administrador en *${groupName}* para borrar mensajes.`
                    });
                    return;
                }
                if (!targetNorm) {
                    await sock.sendMessage(privateChatJid, {
                        text: '❌ Menciona o responde al mensaje de quien deseas silenciar.'
                    });
                    return;
                }

                if (!mutedUsers.has(jid)) mutedUsers.set(jid, new Set());
                mutedUsers.get(jid).add(targetNorm);

                await sock.sendMessage(privateChatJid, {
                    text: `🔇 *Mute Flash activado* en *${groupName}*. Sus mensajes se borrarán automáticamente.`
                });
                break;
            }

            case 'um': {
                if (!targetNorm) {
                    await sock.sendMessage(privateChatJid, {
                        text: '❌ Menciona o responde al mensaje del usuario.'
                    });
                    return;
                }
                if (mutedUsers.has(jid)) mutedUsers.get(jid).delete(targetNorm);

                await sock.sendMessage(privateChatJid, {
                    text: `🔊 *Mute Flash desactivado* en *${groupName}*.`
                });
                break;
            }
        }
    } catch (error) {
        console.error(`[commandHandler] Error en .${cmd}:`, error.message);
    }
}
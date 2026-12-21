// handlers/ghostTagHandler.js

const activeGhostTags = new Set();

export async function handleGhostTag(message, sock, config) {
    try {
        const { key, message: msg } = message;
        if (!msg || !key?.remoteJid) return;

        const jid = key.remoteJid;
        const sender = key.fromMe ? (sock.user.id.split(':')[0] + '@s.whatsapp.net') : (key.participant || key.remoteJid);
        const isGroup = jid.endsWith('@g.us');
        
        const text = extractText(msg);
        if (!text) return; 

        const lowerText = text.toLowerCase().trim();
        const stateKey = `${jid}_${sender}`;

        // ════════════════════════════════════════════════════════════
        // 1. ACTIVAR / DESACTIVAR (MODO EDICIÓN)
        // ════════════════════════════════════════════════════════════
        if (lowerText === '.tag on') {
            if (!isGroup) return;
            activeGhostTags.add(stateKey);
            
            // Editamos el comando en lugar de borrarlo
            if (key.fromMe) {
                await sock.sendMessage(jid, { text: '...', edit: key }).catch(() => {});
            }

            // Confirmación al privado
            await sock.sendMessage(sender, { 
                text: '👻 *Modo Fantasma ACTIVADO*\nCambié tu comando a "..." para disimular. Todo lo que escribas ahora mencionará a todos de forma invisible mediante edición.' 
            });
            return;
        }

        if (lowerText === '.tag off') {
            if (activeGhostTags.has(stateKey)) {
                activeGhostTags.delete(stateKey);
                
                // Editamos el comando en lugar de borrarlo
                if (key.fromMe) {
                    await sock.sendMessage(jid, { text: '...', edit: key }).catch(() => {});
                }

                // Confirmación al privado
                await sock.sendMessage(sender, { text: '✅ *Modo Fantasma DESACTIVADO*' });
            }
            return;
        }

        // ════════════════════════════════════════════════════════════
        // 2. INTERCEPTAR MENSAJES Y EDITARlos (SIN BORRAR NADA)
        // ════════════════════════════════════════════════════════════
        if (activeGhostTags.has(stateKey) && isGroup) {
            
            if (msg?.extendedTextMessage?.contextInfo?.mentionedJid?.length > 0) return;
            if (lowerText.startsWith('.')) return;
            // IMPORTANTE: Evita que el bot re-procese el mensaje que acaba de editar
            if (msg.protocolMessage) return; 

            const groupMeta = await sock.groupMetadata(jid);
            const allMembers = groupMeta.participants
                .map(p => p.id)
                .filter(id => id !== sender && id !== (sock.user.id.split(':')[0] + '@s.whatsapp.net'));

            // Solo podemos editar si el mensaje fue enviado por nosotros mismos (Self-Bot)
            if (key.fromMe) {
                await sock.sendMessage(jid, {
                    text: text, 
                    edit: key,  // Inyectamos la edición
                    mentions: allMembers 
                });
            }
        }
    } catch (err) {
        console.error('[GhostTag] Error:', err);
    }
}

function extractText(msg) {
    const inner = msg?.ephemeralMessage?.message || msg;
    if (inner?.conversation) return inner.conversation;
    if (inner?.extendedTextMessage?.text) return inner.extendedTextMessage.text;
    return '';
}
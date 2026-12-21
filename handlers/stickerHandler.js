// handlers/stickerHandler.js
import { downloadMediaMessage, downloadContentFromMessage, delay } from '@whiskeysockets/baileys';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import tmp from 'tmp-promise';
import fs from 'fs/promises';
import path from 'path';

ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH || ffmpegStatic);

console.log('[stickerHandler] Cargado — BESTIA');

const STICKER_CMDS = ['.s', '.sticker', '.saudio'];

export async function handleSticker(message, sock, config) {
    try {
        const { key, message: msg } = message;
        if (!msg || !key?.remoteJid) return;

        const jid = key.remoteJid;
        const fromMe = Boolean(key.fromMe);
        const text = extractText(msg);
        if (!text) return;

        const lower = text.toLowerCase().trim();
        const prefix = config?.bot?.prefix?.toggle || '.';

        const isCreateSticker = STICKER_CMDS.some(cmd => lower === cmd || lower.startsWith(cmd + ' '));
        const isToImg = lower === `${prefix}toimg`;

        if (!isCreateSticker && !isToImg) return;

        const unwrapMessage = (mWrapper) => {
            if (!mWrapper) return null;
            let m = mWrapper.message || mWrapper;
            for (let i = 0; i < 8; i++) {
                if (m.ephemeralMessage) m = m.ephemeralMessage.message;
                else if (m.viewOnceMessage) m = m.viewOnceMessage.message;
                else if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
                else if (m.viewOnceMessageV2Extension) m = m.viewOnceMessageV2Extension.message;
                else if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;
                else break;
            }
            return m;
        };

        const innerObj = unwrapMessage(msg);
        const quotedCtx = innerObj?.extendedTextMessage?.contextInfo;
        const rawQuoted = quotedCtx?.quotedMessage;
        const quotedObj = unwrapMessage(rawQuoted);

        const isQuoted = !!quotedObj;
        const targetObj = isQuoted ? quotedObj : innerObj;

        // ====================== TOIMG ======================
        if (isToImg) {
            sock.sendMessage(jid, { react: { text: '🖼️', key } }).catch(() => {});
            const ownerJid = resolveOwnerJid(sock, config);
            const targetJid = fromMe ? (ownerJid || jid) : jid;

            let webpBuffer = null;

            const stickerMsg = targetObj?.stickerMessage;
            if (stickerMsg) {
                webpBuffer = await downloadMediaUltraForced(
                    sock, message, jid, isQuoted, quotedCtx, rawQuoted, stickerMsg, 'sticker'
                );
            }
            

            if (!webpBuffer) throw new Error('No se pudo obtener el sticker.');
            await processToImg(webpBuffer, targetJid, sock, message);
            return;
        }

        // ====================== CREAR STICKER ======================
        if (isCreateSticker) {
            const imageMsg = targetObj?.imageMessage;
            const videoMsg = targetObj?.videoMessage || targetObj?.ptvMessage;
            const documentMsg = targetObj?.documentMessage;

            let mediaMsg = null;
            let mediaType = null;
            let isVideo = false;

            if (videoMsg) {
                mediaMsg = videoMsg;
                mediaType = targetObj?.ptvMessage ? 'ptv' : 'video';
                isVideo = true;
            } else if (imageMsg) {
                mediaMsg = imageMsg;
                mediaType = 'image';
            } else if (documentMsg && (documentMsg.mimetype?.includes('video') || documentMsg.mimetype?.includes('image'))) {
                mediaMsg = documentMsg;
                mediaType = 'document';
                isVideo = documentMsg.mimetype.includes('video');
            }

            let mediaBuffer = null;

            console.log(`[Sticker] .s isQuoted=${isQuoted} stanzaId=${quotedCtx?.stanzaId || 'N/A'}`);

            if (!mediaMsg && !mediaBuffer) {
                await sock.sendMessage(jid, {
                    text: '🖼️ Responde a una *imagen/video* con *.s*'
                }, { quoted: message });
                return;
            }

            sock.sendMessage(jid, { react: { text: '🪄', key } }).catch(() => {});

            // Descarga normal
            if (!mediaBuffer && mediaMsg) {
                mediaBuffer = await downloadMediaUltraForced(
                    sock, message, jid, isQuoted, quotedCtx, rawQuoted, mediaMsg, mediaType
                );
            }

            if (!mediaBuffer) {
                throw new Error(
                    'No se pudo descargar el archivo.\n\n'
                );
            }

            let tempDirHandle = null;
            try {
                tempDirHandle = await tmp.dir({ unsafeCleanup: true });
                const workDir = tempDirHandle.path;
                const inputPath = path.join(workDir, isVideo ? 'input.mp4' : 'input.jpg');
                await fs.writeFile(inputPath, mediaBuffer);

                let hasAudio = false;
                if (isVideo) hasAudio = await checkAudioTrack(inputPath);

                if (isVideo && hasAudio) {
                    const outputPath = path.join(workDir, 'sticker_audio.mp4');
                    await convertVideoToAudioSticker(inputPath, outputPath);
                    const stickerBuffer = await fs.readFile(outputPath);
                    await sock.sendMessage(jid, {
                        video: stickerBuffer, mimetype: 'video/mp4', ptv: true, gifPlayback: false
                    }, { quoted: message });
                } else {
                    const outputPath = path.join(workDir, 'sticker_clean.webp');
                    if (isVideo) await convertVideoToCleanSticker(inputPath, outputPath);
                    else await convertImageToCleanSticker(inputPath, outputPath);
                    const stickerBuffer = await fs.readFile(outputPath);
                    await sock.sendMessage(jid, { sticker: stickerBuffer }, { quoted: message });
                }
            } finally {
                if (tempDirHandle) tempDirHandle.cleanup().catch(() => {});
            }
        }
    } catch (err) {
        console.error('[stickerHandler] ERROR:', err.message);
        await sock.sendMessage(message.key.remoteJid, {
            text: `❌ ${err.message}`
        }, { quoted: message }).catch(() => {});
    }
}

async function downloadMediaUltraForced(sock, message, jid, isQuoted, quotedCtx, rawQuoted, mediaMsg, mediaType) {
    if (!mediaMsg) return null;

    console.log('[Sticker] Campos:', Object.keys(mediaMsg || {}));
    console.log('[Sticker] mediaKey?', !!mediaMsg.mediaKey, '| directPath?', !!mediaMsg.directPath, '| url?', !!mediaMsg.url);

    const streamType = mediaType === 'ptv' ? 'video' : mediaType === 'document' ? 'document' : mediaType;

    try {
        const stream = await downloadContentFromMessage(mediaMsg, streamType);
        const chunks = [];
        for await (const c of stream) chunks.push(c);
        if (chunks.length) return Buffer.concat(chunks);
    } catch (e) {
        console.log('[Sticker] stream:', e.message);
    }

    try {
        const msgToDownload = isQuoted
            ? { key: { remoteJid: jid, id: quotedCtx?.stanzaId, participant: quotedCtx?.participant, fromMe: false }, message: rawQuoted }
            : message;
        const buf = await downloadMediaMessage(msgToDownload, 'buffer', {}, {
            reuploadRequest: sock.updateMediaMessage, timeoutMs: 25000
        });
        if (buf?.length) return buf;
    } catch (e) {
        console.log('[Sticker] downloadMediaMessage:', e.message);
    }

    try {
        const targetMsg = isQuoted
            ? { key: { remoteJid: jid, id: quotedCtx?.stanzaId, participant: quotedCtx?.participant, fromMe: false }, message: rawQuoted }
            : message;
        await sock.updateMediaMessage(targetMsg).catch(() => null);
        await delay(1200);
        const buf = await downloadMediaMessage(targetMsg, 'buffer', {}, {
            reuploadRequest: sock.updateMediaMessage, timeoutMs: 30000
        });
        if (buf?.length) return buf;
    } catch (e) {
        console.log('[Sticker] update:', e.message);
    }

    for (const type of ['image', 'video', 'document', 'sticker', 'audio']) {
        try {
            const stream = await downloadContentFromMessage(mediaMsg, type);
            const chunks = [];
            for await (const c of stream) chunks.push(c);
            if (chunks.length) return Buffer.concat(chunks);
        } catch (_) {}
    }

    return null;
}

async function processToImg(webpBuffer, targetJid, sock, message) {
    const frames = extractWebpFrames(webpBuffer);
    const animated = frames.length > 1;
    const tmpDir = await tmp.dir({ unsafeCleanup: true });
    try {
        const workDir = tmpDir.path;
        if (!animated) {
            const buf = frames.length === 1 ? frames[0].buffer : webpBuffer;
            const inP = path.join(workDir, 's.webp');
            const outP = path.join(workDir, 's.png');
            await fs.writeFile(inP, buf);
            await convertStaticToHdPng(inP, outP);
            await sock.sendMessage(targetJid, { image: await fs.readFile(outP), mimetype: 'image/png' }, { quoted: message });
        } else {
            const outP = path.join(workDir, 's.mp4');
            await convertAnimatedFramesToMp4(frames, workDir, outP);
            await sock.sendMessage(targetJid, { video: await fs.readFile(outP), mimetype: 'video/mp4', gifPlayback: false }, { quoted: message });
        }
    } finally {
        tmpDir.cleanup().catch(() => {});
    }
}

function checkAudioTrack(filePath) {
    return new Promise(resolve => {
        ffmpeg.ffprobe(filePath, (err, meta) => {
            if (err) return resolve(false);
            resolve(meta.streams.some(s => s.codec_type === 'audio'));
        });
    });
}

function convertVideoToAudioSticker(input, output) {
    return new Promise((resolve, reject) => {
        ffmpeg(input).inputOptions(['-t', '10']).outputOptions([
            '-vf', 'fps=20,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24',
            '-c:a', 'aac', '-b:a', '64k', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'
        ]).on('error', e => reject(new Error(e.message))).on('end', resolve).save(output);
    });
}

function convertImageToCleanSticker(input, output) {
    return new Promise((resolve, reject) => {
        ffmpeg(input).outputOptions([
            '-vf', 'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
            '-c:v', 'libwebp', '-lossless', '0', '-q:v', '88', '-preset', 'picture', '-frames:v', '1', '-an'
        ]).on('error', e => reject(new Error(e.message))).on('end', resolve).save(output);
    });
}

function convertVideoToCleanSticker(input, output) {
    return new Promise((resolve, reject) => {
        ffmpeg(input).inputOptions(['-t', '7']).outputOptions([
            '-vf', 'fps=15,scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
            '-c:v', 'libwebp', '-lossless', '0', '-q:v', '75', '-loop', '0', '-preset', 'default', '-an'
        ]).on('error', e => reject(new Error(e.message))).on('end', resolve).save(output);
    });
}

function convertStaticToHdPng(input, output) {
    return new Promise((resolve, reject) => {
        ffmpeg(input).outputOptions([
            '-vf', 'scale=1080:1080:flags=lanczos,unsharp=5:5:0.8:3:3:0.4', '-frames:v', '1', '-compression_level', '3'
        ]).on('error', e => reject(new Error(e.message))).on('end', resolve).save(output);
    });
}

async function convertAnimatedFramesToMp4(frames, workDir, output) {
    if (!frames?.length) throw new Error('Sin fotogramas');
    const totalMs = frames.reduce((a, f) => a + f.durationMs, 0) || frames.length * 40;
    const fps = Math.max(1, Math.min(60, Math.round((frames.length * 1000) / totalMs)));
    for (let i = 0; i < frames.length; i++) {
        await fs.writeFile(path.join(workDir, `frame_${String(i).padStart(4, '0')}.webp`), frames[i].buffer);
    }
    return new Promise((resolve, reject) => {
        ffmpeg().input(path.join(workDir, 'frame_%04d.webp'))
            .inputOptions(['-framerate', String(fps)])
            .outputOptions(['-vf', 'fps=30,scale=1080:1080:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-movflags', '+faststart', '-an'])
            .on('error', e => reject(new Error(e.message))).on('end', resolve).save(output);
    });
}

function extractWebpFrames(buf) {
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return [];
    const frames = [];
    let offset = 12;
    while (offset + 8 <= buf.length) {
        const fourCC = buf.toString('ascii', offset, offset + 4);
        const chunkSize = buf.readUInt32LE(offset + 4);
        const dataStart = offset + 8;
        if (dataStart + chunkSize > buf.length) break;
        if (fourCC === 'ANMF' && chunkSize > 16) {
            const durationMs = buf[dataStart + 12] | (buf[dataStart + 13] << 8) | (buf[dataStart + 14] << 16);
            const payload = buf.subarray(dataStart + 16, dataStart + chunkSize);
            const header = Buffer.alloc(12);
            header.write('RIFF', 0, 'ascii');
            header.writeUInt32LE(4 + payload.length, 4);
            header.write('WEBP', 8, 'ascii');
            frames.push({ durationMs: durationMs > 0 ? durationMs : 40, buffer: Buffer.concat([header, payload]) });
        }
        offset = dataStart + chunkSize + (chunkSize % 2);
    }
    return frames;
}

function extractText(msg) {
    const inner = msg?.ephemeralMessage?.message || msg;
    if (inner?.conversation) return inner.conversation.trim();
    if (inner?.extendedTextMessage?.text) return inner.extendedTextMessage.text.trim();
    if (inner?.imageMessage?.caption) return inner.imageMessage.caption.trim();
    if (inner?.videoMessage?.caption) return inner.videoMessage.caption.trim();
    return '';
}

function resolveOwnerJid(sock, config) {
    const configured = config?.bot?.owner;
    if (configured && configured !== 'number@s.whatsapp.net') return configured;
    const rawId = sock?.user?.id;
    return rawId ? `${rawId.split(':')[0].split('@')[0]}@s.whatsapp.net` : null;
}
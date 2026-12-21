// handlers/tiktokHandler.js - TikTok Downloader ULTRA DIOS 2026
// .tk  [link] → Video MP4 original sin watermark ni compresión
// .tk2 [link] → Audio extraído como nota de voz nítida

import fetch from 'node-fetch';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import tmp from 'tmp-promise';
import fs from 'fs-extra';

ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH || ffmpegStatic);

console.log('[tiktokHandler] Cargado OK — .tk (Video Original HD) y .tk2 (Audio PTT)');

const PREFIXES = ['.tk2', '.tk'];

export async function handleTikTok(message, sock, config) {
    const { key, message: msg } = message;
    if (!msg || !key?.remoteJid) return;

    const jid = key.remoteJid;
    const inner = msg?.ephemeralMessage?.message || msg;
    const text = (inner?.conversation || inner?.extendedTextMessage?.text || '').trim();
    if (!text) return;

    const lower = text.toLowerCase();
    const matchedPrefix = PREFIXES.find(p => lower.startsWith(p + ' ') || lower === p);
    if (!matchedPrefix) return;

    const isAudioRequest = matchedPrefix === '.tk2';

    // Extrae cualquier enlace corto o largo de TikTok aunque tenga texto alrededor
    const urlMatch = text.match(/https?:\/\/(?:www\.|vm\.|vt\.|m\.)?tiktok\.com\/[^\s]+/i);
    const url = urlMatch ? urlMatch[0] : null;

    if (!url) {
        await sock.sendMessage(jid, {
            text: '🎬 *Uso correcto:*\n• *.tk* [enlace] (Video original sin marca de agua)\n• *.tk2* [enlace] (Audio en nota de voz)\n\n_Acepta enlaces largos o cortos (vm.tiktok / vt.tiktok)._'
        }, { quoted: message });
        return;
    }

    sock.sendMessage(jid, { react: { text: isAudioRequest ? '🎙️' : '🎬', key } }).catch(() => {});
    console.log(`[tiktok] Comando: ${matchedPrefix} | URL: ${url}`);

    let tempInputFile = null;
    let tempOutputFile = null;

    try {
        const mediaData = await fetchTikTokMedia(url);

        if (!mediaData.videoUrl && !mediaData.audioUrl) {
            throw new Error('No se encontraron enlaces directos en la respuesta.');
        }

        if (!isAudioRequest) {
            // 🎬 .tk → VIDEO ORIGINAL TAL CUAL (SIN RE-CODIFICAR)
            if (!mediaData.videoUrl) throw new Error('Video sin marca de agua no disponible.');

            const res = await fetch(mediaData.videoUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
                    'Referer': 'https://www.tikwm.com/'
                }
            });

            if (!res.ok) throw new Error(`Error HTTP al bajar video: ${res.status}`);

            const videoBuffer = Buffer.from(await res.arrayBuffer());
            if (videoBuffer.length < 5000) throw new Error('El video descargado está vacío o corrupto.');

            await sock.sendMessage(jid, {
                video: videoBuffer,
                mimetype: 'video/mp4',
                caption: mediaData.title ? `🎬 ${mediaData.title}` : '🎬 TikTok HD'
            }, { quoted: message });

            console.log(`[tiktok] ✅ Video original enviado (${(videoBuffer.length / (1024 * 1024)).toFixed(2)} MB)`);

        } else {
            // 🎙️ .tk2 → AUDIO COMO NOTA DE VOZ (CON RESPALDO DESDE VIDEO)
            const sourceUrl = mediaData.audioUrl || mediaData.videoUrl;
            const isFromVideo = !mediaData.audioUrl;

            const res = await fetch(sourceUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
                    'Referer': 'https://www.tikwm.com/'
                }
            });

            if (!res.ok) throw new Error(`Error HTTP al bajar fuente de audio: ${res.status}`);

            tempInputFile = await tmp.file({ postfix: isFromVideo ? '.mp4' : '.m4a' });
            const inputBuffer = Buffer.from(await res.arrayBuffer());
            await fs.writeFile(tempInputFile.path, inputBuffer);

            tempOutputFile = await tmp.file({ postfix: '.ogg' });
            const outputPath = tempOutputFile.path;

            await new Promise((resolve, reject) => {
                ffmpeg(tempInputFile.path)
                    .noVideo()
                    .audioCodec('libopus')
                    .audioBitrate('96k')
                    .audioChannels(1)
                    .audioFrequency(48000)
                    .format('ogg')
                    .outputOptions([
                        '-vbr', 'on',
                        '-compression_level', '6',
                        '-frame_duration', '20'
                    ])
                    .on('error', reject)
                    .on('end', resolve)
                    .save(outputPath);
            });

            const audioBuffer = await fs.readFile(outputPath);

            await sock.sendMessage(jid, {
                audio: audioBuffer,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true
            }, { quoted: message });

            console.log('[tiktok] ✅ Audio PTT enviado correctamente');
        }

    } catch (err) {
        console.error('[tiktok] ERROR:', err.message || err);
        await sock.sendMessage(jid, {
            text: '❌ No se pudo descargar este TikTok. Verifica que el video no sea privado o inténtalo de nuevo.'
        }, { quoted: message }).catch(() => {});
    } finally {
        if (tempInputFile) await tempInputFile.cleanup().catch(() => {});
        if (tempOutputFile) await tempOutputFile.cleanup().catch(() => {});
    }
}

async function fetchTikTokMedia(tiktokUrl) {
    const normalizeUrl = (u) => {
        if (!u) return null;
        return u.startsWith('/') ? `https://www.tikwm.com${u}` : u;
    };

    // Intento 1: TikWM vía POST con parámetro hd=1 (Obtiene calidad original sin compresión)
    try {
        const params = new URLSearchParams();
        params.append('url', tiktokUrl);
        params.append('hd', '1');

        const res = await fetch('https://www.tikwm.com/api/', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
            },
            body: params
        });

        const json = await res.json();
        if (json?.code === 0 && json?.data) {
            const d = json.data;
            // Prioriza hdplay (sin compresión) antes que play
            const rawVideo = d.hdplay || d.play || d.wmplay;
            const rawAudio = d.music || d.music_info?.play;
            const cleanTitle = (d.title || '').replace(/\s+/g, ' ').trim().slice(0, 100);

            if (rawVideo || rawAudio) {
                return {
                    videoUrl: normalizeUrl(rawVideo),
                    audioUrl: normalizeUrl(rawAudio),
                    title: cleanTitle
                };
            }
        }
    } catch (e) {
        console.log('[tiktok] Falló API principal (TikWM), probando respaldo...');
    }

    // Intento 2: Respaldo con Tiklydown
    try {
        const res = await fetch(`https://api.tiklydown.eu.org/api/download?url=${encodeURIComponent(tiktokUrl)}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
        });
        const json = await res.json();
        if (json?.video?.noWatermark || json?.music?.play_url) {
            return {
                videoUrl: json.video?.noWatermark || json.video?.watermark || null,
                audioUrl: json.music?.play_url || null,
                title: (json.title || '').slice(0, 100)
            };
        }
    } catch (e) {
        console.log('[tiktok] Falló API de respaldo.');
    }

    return { videoUrl: null, audioUrl: null, title: '' };
}
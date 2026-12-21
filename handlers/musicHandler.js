// handlers/musicHandler.js
import youtubedl from 'youtube-dl-exec';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import tmp from 'tmp-promise';
import fs from 'fs/promises';
import path from 'path';

ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH || 'ffmpeg');

console.log('[musicHandler] Cargado — Audio (.play) y Video MP4 HD (.play2) [PARCHE YOUTUBE APLICADO]');

const PREFIXES = ['.yt', '.play', '.p', '.play2', '.musica', '.musica2'];

const audioCacheById = new Map();
const queryToIdCache = new Map();
const MAX_CACHE_ITEMS = 40;
const CACHE_TTL_MS = 45 * 60 * 1000;

const YT_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    'Referer': 'https://www.youtube.com/'
};

export async function handleMusic(message, sock, config) {
    const { key, message: msg } = message;
    if (!msg || !key?.remoteJid) return;

    const jid = key.remoteJid;
    const inner = msg?.ephemeralMessage?.message || msg;
    const text = (inner?.conversation || inner?.extendedTextMessage?.text || '').trim();
    if (!text) return;

    const lower = text.toLowerCase();
    const matched = PREFIXES.find(p => lower.startsWith(p + ' ') || lower === p);
    if (!matched) return;

    const isVideoRequest = matched === '.play2' || matched === '.musica2';
    const typeLabel = isVideoRequest ? 'Video HD (Máx 30s)' : 'Audio';
    
    const rawQuery = text.slice(matched.length).trim();
    if (!rawQuery) {
        await sock.sendMessage(jid, {
            text:
                '🎙️ *Uso rápido:*\n' +
                '• *.play* o *.musica* nombre/link (Audio)\n' +
                '• *.play2* o *.musica2* nombre/link (Video HD Máxima Calidad - Máx 30s)\n' +
                '• Agrega el tiempo al final para recortar: *0:34 1:30*'
        }, { quoted: message });
        return;
    }

    let { query, startSec, endSec } = splitQueryAndTrim(rawQuery);
    if (!query) {
        await sock.sendMessage(jid, { text: '❌ Escribe el nombre o link después del comando.' });
        return;
    }

    if (startSec != null && endSec != null && endSec <= startSec) {
        await sock.sendMessage(jid, { text: '❌ El tiempo final debe ser mayor que el inicial.' });
        return;
    }

    // 🔥 LIMITADOR A 30 SEGUNDOS PARA VIDEO
    if (isVideoRequest) {
        if (startSec == null) startSec = 0; 
        if (endSec == null) endSec = startSec + 30; 
        
        if ((endSec - startSec) > 30) {
            endSec = startSec + 30; 
        }
    }

    const maxDuration = 999999; 
    const trimSuffix = `|${startSec ?? ''}|${endSec ?? ''}|${isVideoRequest ? 'vid' : 'aud'}`;
    const normalizedQueryKey = `${query.toLowerCase()}${trimSuffix}`;

    const directCached = getCachedAudio(normalizedQueryKey);
    if (directCached) {
        await sendMediaMessage(sock, jid, message, directCached, isVideoRequest);
        console.log(`[music] ⚡ Caché ${typeLabel} instantáneo (<0.3s) → ${directCached.title}`);
        return;
    }

    sock.sendMessage(jid, { react: { text: isVideoRequest ? '🎬' : '🎙️', key } }).catch(() => {});

    const t0 = Date.now();
    let tempDirHandle = null;

    try {
        let videoId = extractYoutubeVideoId(query);
        if (!videoId) {
            videoId = await fastSearchYoutubeId(query);
        }

        if (videoId) {
            const idCacheKey = `${videoId}${trimSuffix}`;
            const cachedById = getCachedAudio(idCacheKey);
            if (cachedById) {
                queryToIdCache.set(normalizedQueryKey, idCacheKey);
                await sendMediaMessage(sock, jid, message, cachedById, isVideoRequest);
                console.log(`[music] ⚡ Caché ${typeLabel} por ID (<0.3s) → ${cachedById.title}`);
                return;
            }
        }

        const cleanTarget = videoId
            ? `https://www.youtube.com/watch?v=${videoId}`
            : `ytsearch1:${query}`;

        tempDirHandle = await tmp.dir({ unsafeCleanup: true });
        const workDir = tempDirHandle.path;
        
        const outExt = isVideoRequest ? 'mp4' : 'ogg';
        const outputPath = path.join(workDir, `media_output.${outExt}`);
        const trim = startSec != null && endSec != null ? { startSec, endSec } : null;

        const { downloadedPath, title, expectedDuration, resolvedId } = await singlePassDownload(
            cleanTarget,
            workDir,
            trim,
            maxDuration,
            isVideoRequest
        );

        if (isVideoRequest) {
            await transcodeToCompatibleVideo(downloadedPath, outputPath);
        } else {
            await transcodeToUniversalPttVoice(downloadedPath, outputPath);
        }

        const { size } = await fs.stat(outputPath);
        if (size < 2048) throw new Error(`${typeLabel} generado demasiado pequeño o vacío.`);

        const fallbackSec = Math.max(1, Math.ceil(expectedDuration || 1));
        const mediaBuffer = await fs.readFile(outputPath);
        
        let sendSeconds = fallbackSec;
        let waveform = null;

        if (!isVideoRequest) {
            const results = await Promise.all([
                getRealDurationFast(outputPath, fallbackSec),
                generateWaveformUltraFast(outputPath)
            ]);
            sendSeconds = results[0];
            waveform = results[1];
        }

        const safeTitle = sanitizeTitle(title);
        const cacheEntry = {
            title: safeTitle,
            buffer: mediaBuffer,
            seconds: sendSeconds,
            waveform,
            timestamp: Date.now()
        };

        saveCachedAudio(normalizedQueryKey, cacheEntry);
        const finalId = resolvedId || videoId;
        if (finalId) {
            const idKey = `${finalId}${trimSuffix}`;
            saveCachedAudio(idKey, cacheEntry);
            queryToIdCache.set(normalizedQueryKey, idKey);
        }

        await sendMediaMessage(sock, jid, message, cacheEntry, isVideoRequest);

        const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
        console.log(`[music] ✅ ${typeLabel} enviado en ${elapsed}s | ${sendSeconds}s → ${safeTitle}`);
    } catch (err) {
        console.error('[music] ERROR:', err.message);
        const userMsg = err.message.startsWith('⛔')
            ? err.message
            : `❌ No se pudo descargar el ${typeLabel.toLowerCase()}. El enlace podría estar bloqueado o caído.`;
        await sock.sendMessage(jid, { text: userMsg }).catch(() => {});
    } finally {
        if (tempDirHandle) {
            tempDirHandle.cleanup().catch(() => {});
        }
    }
}

async function sendMediaMessage(sock, jid, quotedMsg, entry, isVideo) {
    if (isVideo) {
        await sock.sendMessage(
            jid,
            {
                video: entry.buffer,
                caption: `🎬 ${entry.title}`,
                mimetype: 'video/mp4'
            },
            { quoted: quotedMsg }
        );
    } else {
        await sock.sendMessage(
            jid,
            {
                audio: entry.buffer,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true,
                seconds: entry.seconds,
                waveform: entry.waveform
            },
            { quoted: quotedMsg }
        );
    }
}

// 🔥 FUNCIÓN BLINDADA ANTI-ERRORES DE YOUTUBE 🔥
async function singlePassDownload(target, workDir, trim, maxDuration, isVideo) {
    const baseName = `dl_${Date.now()}`;
    const outTemplate = path.join(workDir, `${baseName}.%(ext)s`);

    const formatSelection = isVideo 
    ? 'bestvideo[height<=1080]+bestaudio/best' 
    : 'bestaudio/best';

    const attempts = [
        {
            extractorArgs: 'youtube:player_client=android,ios,tv',
            format: formatSelection,
            noCheckFormats: true
        },
        {
            extractorArgs: 'youtube:player_client=tv_embedded,mediaconnect',
            format: formatSelection,
            noCheckFormats: false
        }
    ];

    let rawOutput = null;
    let lastErr = null;

    for (const attempt of attempts) {
        try {
            const opts = {
                noPlaylist: true,
                noWarnings: true,
                noCheckCertificates: true,
                geoBypass: true,
                format: attempt.format,
                extractorArgs: attempt.extractorArgs,
                matchFilter: `duration <= ${maxDuration}`,
                printJson: true,
                output: outTemplate,
                noPart: true,
                concurrentFragments: 16,
                retries: 2,
                fragmentRetries: 2,
                socketTimeout: 8,
                ffmpegLocation: ffmpegStatic
            };

            if (isVideo) {
                opts.mergeOutputFormat = 'mp4';
            }

            if (attempt.noCheckFormats) opts.noCheckFormats = true;

            if (trim?.startSec != null && trim?.endSec != null) {
                opts.downloadSections = `*${ytdlpSectionTime(trim.startSec)}-${ytdlpSectionTime(trim.endSec)}`;
                opts.forceKeyframesAtCuts = true;
            }

            rawOutput = await youtubedl(target, opts);
            break;
        } catch (err) {
            lastErr = err;
            console.error('[youtube-dl] Falla al intentar descargar:', err.message);
            if (String(err.message).includes('does not pass filter')) {
                throw new Error(`⛔ El contenido supera el límite máximo de ${formatClock(maxDuration)}.`);
            }
        }
    }

    const files = await fs.readdir(workDir);
    const downloadedFile = files.find(f => f.startsWith(`${baseName}.`) && !f.endsWith('.part'));

    if (!downloadedFile) {
        throw lastErr || new Error('No se pudo descargar el archivo original.');
    }

    const info = typeof rawOutput === 'string'
        ? safeParseJsonLine(rawOutput)
        : (rawOutput?.entries?.[0] || rawOutput || {});

    const expectedDuration = trim
        ? (trim.endSec - trim.startSec)
        : Math.floor(info?.duration || 0);

    return {
        downloadedPath: path.join(workDir, downloadedFile),
        title: info?.title || info?.fulltitle || 'Archivo multimedia',
        expectedDuration,
        resolvedId: info?.id || null
    };
}

function safeParseJsonLine(text) {
    const lines = String(text).trim().split('\n').reverse();
    for (const line of lines) {
        if (line.startsWith('{')) {
            try { return JSON.parse(line); } catch {}
        }
    }
    return {};
}

async function fastSearchYoutubeId(query) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
        const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`;
        const res = await fetch(searchUrl, {
            signal: controller.signal,
            headers: YT_HEADERS
        });
        if (!res.ok) return null;
        const html = await res.text();
        const match = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
        return match ? match[1] : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function transcodeToCompatibleVideo(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .inputOptions(['-threads', '0'])
            .outputOptions([
                '-c:v', 'libx264',
                '-preset', 'ultrafast',
                '-crf', '23', 
                '-c:a', 'aac',
                '-b:a', '192k', 
                '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart'
            ])
            .on('error', (err) => {
                console.error('[FFmpeg Error]', err.message);
                reject(err);
            })
            .on('end', resolve)
            .save(outputPath);
    });
}

function transcodeToUniversalPttVoice(inputPath, outputPath) {
    const pttSoftFilter = [
        'bass=g=-2.0:f=95:w=0.6',
        'treble=g=1.5:f=6500:w=0.6',
        'aphaser=in_gain=0.85:out_gain=0.9:delay=2.5:decay=0.35:speed=0.25:type=t',
        'aecho=0.85:0.88:32:0.16',
        'dynaudnorm=f=200:g=21:p=0.75:m=5',
        'volume=0.76'
    ].join(',');

    return new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .inputOptions(['-threads', '0'])
            .audioCodec('libopus')
            .audioFrequency(48000)
            .audioBitrate('64k')
            .audioChannels(1)
            .format('ogg')
            .outputOptions([
                '-vn',
                '-map_metadata', '-1',
                '-threads', '0',
                '-application', 'voip',
                '-frame_duration', '20',
                '-compression_level', '2',
                '-af', pttSoftFilter
            ])
            .on('error', reject)
            .on('end', resolve)
            .save(outputPath);
    });
}

function getRealDurationFast(filePath, fallbackSec) {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err || !metadata?.format?.duration) {
                return resolve(Math.max(1, fallbackSec));
            }
            const realSec = Math.ceil(metadata.format.duration);
            resolve(realSec > 0 ? realSec : Math.max(1, fallbackSec));
        });
    });
}

function generateWaveformUltraFast(audioPath) {
    return new Promise((resolve) => {
        const chunks = [];
        const fallback = () => {
            const arr = new Uint8Array(64);
            for (let i = 0; i < 64; i++) arr[i] = 28 + ((i * 13) % 42);
            return arr;
        };

        const proc = ffmpeg(audioPath)
            .audioFrequency(1600)
            .audioChannels(1)
            .format('s16le')
            .on('error', () => resolve(fallback()))
            .pipe();

        proc.on('error', () => resolve(fallback()));
        proc.on('data', (chunk) => chunks.push(chunk));
        proc.on('end', () => {
            const raw = Buffer.concat(chunks);
            const samples = Math.floor(raw.length / 2);
            const bars = 64;
            const waveform = new Uint8Array(bars);

            if (samples < bars) {
                for (let i = 0; i < bars; i++) waveform[i] = 35;
                return resolve(waveform);
            }

            const blockSize = Math.floor(samples / bars);
            const peaks = [];

            for (let i = 0; i < bars; i++) {
                let maxVal = 0;
                const start = i * blockSize;
                for (let j = 0; j < blockSize; j++) {
                    const idx = (start + j) * 2;
                    if (idx + 1 < raw.length) {
                        const val = Math.abs(raw.readInt16LE(idx));
                        if (val > maxVal) maxVal = val;
                    }
                }
                peaks.push(maxVal);
            }

            const globalMax = Math.max(...peaks, 1);
            for (let i = 0; i < bars; i++) {
                waveform[i] = Math.min(85, Math.max(8, Math.round((peaks[i] / globalMax) * 85)));
            }

            resolve(waveform);
        });
    });
}

function getCachedAudio(key) {
    const mappedKey = queryToIdCache.get(key) || key;
    const entry = audioCacheById.get(mappedKey);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
        audioCacheById.delete(mappedKey);
        queryToIdCache.delete(key);
        return null;
    }
    return entry;
}

function saveCachedAudio(key, entry) {
    if (audioCacheById.size >= MAX_CACHE_ITEMS) {
        const oldestKey = audioCacheById.keys().next().value;
        audioCacheById.delete(oldestKey);
    }
    audioCacheById.set(key, entry);
}

function extractYoutubeVideoId(query) {
    const match = query.match(
        /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i
    );
    return match ? match[1] : null;
}

function sanitizeTitle(rawTitle) {
    return String(rawTitle || 'Multimedia')
        .replace(/[*_~`]/g, '')
        .replace(/\s+/g, ' ')
        .trim() || 'Multimedia';
}

function formatClock(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
        : `${m}:${String(sec).padStart(2, '0')}`;
}

function parseTimeToken(token) {
    if (!/^\d+(?::\d{1,2}){0,2}$/.test(token)) return null;
    if (!token.includes(':')) return parseInt(token, 10);
    const parts = token.split(':').map(p => parseInt(p, 10));
    if (parts.some(n => Number.isNaN(n))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
}

function splitQueryAndTrim(raw) {
    const parts = raw.trim().split(/\s+/);
    const sets = [];
    while (parts.length > 0) {
        const sec = parseTimeToken(parts[parts.length - 1]);
        if (sec === null) break;
        sets.unshift(sec);
        parts.pop();
        if (sets.length >= 2) break;
    }
    return {
        query: parts.join(' '),
        startSec: sets.length >= 2 ? sets[0] : null,
        endSec: sets.length >= 2 ? sets[1] : null
    };
}

function ytdlpSectionTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
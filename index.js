import {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    delay
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createInterface } from 'readline';
import fs from 'fs';

// ---> IMPORTACIONES DE HANDLERS <---
import { config } from './config.js';
import { handleCommands } from './handlers/commandHandler.js';
import { handleMusic } from './handlers/musicHandler.js';
import { handleTikTok } from './handlers/tiktokHandler.js';
import { handleSticker } from './handlers/stickerHandler.js';
import { handleGhostTag } from './handlers/ghostTagHandler.js';
// 🤖 NUEVO: Importamos el AutoReact
import { handleAutoReact } from './handlers/autoreactHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const logger = pino({ level: 'silent' });

class IKXBot {
    constructor() {
        this.sock = null;
        this.reconnectAttempts = 0;
        this.maxReconnects = 15;
        this.isReconnecting = false;
        this.shuttingDown = false;
        this.sessionPath = join(__dirname, 'session');
    }

    async start() {
        if (this.shuttingDown || this.isReconnecting) return;

        try {
            const { state, saveCreds } = await useMultiFileAuthState(this.sessionPath);
            const { version } = await fetchLatestWaWebVersion({});

            this.sock = makeWASocket({
                version,
                logger,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, logger)
                },
                browser: Browsers.ubuntu('Chrome'),
                markOnlineOnConnect: false,
                syncFullHistory: false,
                generateHighQualityLinkPreview: false,
                connectTimeoutMs: 45000,
                defaultQueryTimeoutMs: 45000,
                keepAliveIntervalMs: 30000,
            });

            this.setupEvents(saveCreds, state);
        } catch (error) {
            console.error('❌ Error de inicialización:', error.message);
            this.handleReconnection(500, error.message);
        }
    }

    setupEvents(saveCreds, state) {
        this.sock.ev.on('creds.update', saveCreds);

        this.sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr && !state.creds.registered) {
                console.log('\n🔢 Configuración inicial requerida para IKX...');
                const phoneNumber = await this.askForPhoneNumber();
                
                if (phoneNumber) {
                    try {
                        await delay(1500);
                        const code = await this.sock.requestPairingCode(phoneNumber);
                        console.clear();
                        console.log(`📩 CÓDIGO DE VINCULACIÓN: ${code.match(/.{1,4}/g).join('-')}`);
                        console.log('📱 Ve a WhatsApp > Dispositivos vinculados > Vincular con número');
                    } catch (err) {
                        console.error('❌ Error solicitando código. Verifica tu número:', err.message);
                    }
                }
            }

            if (connection === 'open') {
                this.reconnectAttempts = 0;
                this.isReconnecting = false;
                console.clear();
                console.log('✅ IKX conectado de forma estable en el servidor.');

                const botId = this.sock.user?.id;
                if (botId) {
                    const myNumberJid = botId.split(':')[0] + '@s.whatsapp.net';
                    try {
                        await this.sock.sendMessage(myNumberJid, {
                            text: `🤖 *IKX Operativo*\n\n✅ Conexión exitosa a las ${new Date().toLocaleTimeString('es-ES')}\n⚡ Núcleo en línea (YouTube, TikTok, Stickers, GhostTag y AutoReact).`
                        });
                        console.log('📨 Mensaje de confirmación enviado a tu chat privado.');
                    } catch (e) {
                        console.log('⚠️ IKX conectado, pero no se pudo enviar el mensaje privado.');
                    }
                }
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const reason = lastDisconnect?.error?.message || 'Desconexión desconocida';

                if (statusCode === DisconnectReason.loggedOut) {
                    console.log('🔒 Sesión invalidada. Borrando datos locales y deteniendo IKX...');
                    fs.rmSync(this.sessionPath, { recursive: true, force: true });
                    process.exit(0);
                }

                this.handleReconnection(statusCode, reason);
            }
        });

        this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;

            for (const msg of messages) {
                if (!msg.message) continue;

                // Todos los handlers conectados en fila
                handleCommands(msg, this.sock, config).catch(err => console.error('[Commands Error]:', err.message));
                handleMusic(msg, this.sock, config).catch(err => console.error('[Music Error]:', err.message));
                handleTikTok(msg, this.sock, config).catch(err => console.error('[TikTok Error]:', err.message));
                handleSticker(msg, this.sock, config).catch(err => console.error('[Sticker Error]:', err.message));
                handleGhostTag(msg, this.sock, config).catch(err => console.error('[GhostTag Error]:', err.message));
                handleAutoReact(msg, this.sock, config).catch(err => console.error('[AutoReact Error]:', err.message));

                // Ping simple
                const inner = msg.message?.ephemeralMessage?.message || msg.message;
                const text = (inner?.conversation || inner?.extendedTextMessage?.text || '').trim();
                
                if (text === '.ping' && !msg.key.fromMe) {
                    await this.sock.sendMessage(msg.key.remoteJid, { text: '🏓 Pong! IKX respondiendo a la perfección.' }, { quoted: msg });
                }
            }
        });
    }

    handleReconnection(statusCode, reason) {
        if (this.shuttingDown) return;

        this.isReconnecting = true;
        this.reconnectAttempts++;

        if (this.reconnectAttempts > this.maxReconnects) {
            console.error('\n❌ Límite crítico de reconexiones alcanzado. Protegiendo número...');
            process.exit(1);
        }

        const baseDelay = statusCode === DisconnectReason.restartRequired ? 2000 : 4500 * Math.pow(1.5, this.reconnectAttempts);
        const jitter = Math.floor(Math.random() * 2500);
        const waitTime = Math.min(baseDelay + jitter, 60000);

        console.log(`⚠️ Caída (${statusCode}): ${reason}`);
        console.log(`🔄 Reintento de IKX ${this.reconnectAttempts}/${this.maxReconnects} en ${(waitTime / 1000).toFixed(1)}s...`);

        if (this.sock) {
            this.sock.ev.removeAllListeners();
            try { this.sock.ws?.close(); } catch {}
            this.sock = null;
        }

        setTimeout(() => {
            this.isReconnecting = false;
            this.start();
        }, waitTime);
    }

    async askForPhoneNumber() {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        return new Promise(resolve => {
            rl.question('👉 Ingresa el número para IKX sin signos ni espacios (ej. 593999999999): ', answer => {
                rl.close();
                const cleaned = answer.replace(/\D/g, '');
                resolve(cleaned.length >= 10 ? cleaned : null);
            });
        });
    }

    stop() {
        if (this.shuttingDown) return;
        this.shuttingDown = true;
        console.log('\n🛑 Apagando IKX de forma segura...');
        if (this.sock) {
            this.sock.ev.removeAllListeners();
            try { 
                this.sock.ws?.close();
                this.sock.end(undefined);
            } catch {}
        }
        setTimeout(() => process.exit(0), 1200);
    }
}

const bot = new IKXBot();
bot.start();

process.on('SIGINT', () => bot.stop());
process.on('SIGTERM', () => bot.stop());
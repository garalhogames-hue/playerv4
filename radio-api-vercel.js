// api/status.js - Vercel Serverless Function
import fetch from 'node-fetch';
import xml2js from 'xml2js';

// Cache para evitar requests excessivos
let cache = {
    data: null,
    timestamp: 0,
    ttl: 10000 // 10 segundos
};

// Configuração padrão da rádio
const DEFAULT_CONFIG = {
    streamUrl: 'https://sonicpanel.oficialserver.com/8342/',
    radioName: 'Rádio Habblive',
    
    // Programação padrão quando não conseguir obter do stream
    // Você pode configurar isso baseado na programação real da rádio
    defaultSchedule: {
        // Formato: "HH:MM-HH:MM": { locutor: "Nome", programa: "Nome do Programa" }
        "00:00-06:00": { locutor: "AutoDJ", programa: "Madrugada Musical" },
        "06:00-09:00": { locutor: "Locutor Manhã", programa: "Bom Dia Habblive" },
        "09:00-12:00": { locutor: "Locutor Matinal", programa: "Manhã Total" },
        "12:00-14:00": { locutor: "Locutor Tarde", programa: "Almoço Musical" },
        "14:00-17:00": { locutor: "Locutor Vespertino", programa: "Tarde Show" },
        "17:00-19:00": { locutor: "Locutor Drive", programa: "Drive Time" },
        "19:00-22:00": { locutor: "Locutor Noite", programa: "Noite Habblive" },
        "22:00-00:00": { locutor: "Locutor Night", programa: "Night Club" }
    },
    
    // Mensagens fallback
    fallback: {
        locutor: "AutoDJ",
        programa: "Programação Musical"
    }
};

// Headers CORS
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache, no-store, must-revalidate'
};

export default async function handler(req, res) {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    // Apenas GET é permitido
    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        // Pegar stream URL customizada ou usar padrão
        const streamUrl = req.query.stream || DEFAULT_CONFIG.streamUrl;
        
        // Verificar cache
        const now = Date.now();
        if (cache.data && (now - cache.timestamp) < cache.ttl && cache.data.streamUrl === streamUrl) {
            Object.entries(corsHeaders).forEach(([key, value]) => {
                res.setHeader(key, value);
            });
            return res.status(200).json(cache.data);
        }

        // Buscar informações do stream
        const data = await getStreamData(streamUrl);
        
        // Atualizar cache
        cache.data = { ...data, streamUrl };
        cache.timestamp = now;

        // Enviar resposta
        Object.entries(corsHeaders).forEach(([key, value]) => {
            res.setHeader(key, value);
        });
        
        res.status(200).json(data);
    } catch (error) {
        console.error('Erro no handler:', error);
        
        Object.entries(corsHeaders).forEach(([key, value]) => {
            res.setHeader(key, value);
        });
        
        res.status(500).json({
            error: 'Erro ao buscar informações da rádio',
            online: false,
            locutor: DEFAULT_CONFIG.fallback.locutor,
            programa: DEFAULT_CONFIG.fallback.programa,
            currentSong: '-',
            listeners: 0,
            bitrate: '-'
        });
    }
}

async function getStreamData(streamUrl) {
    const baseUrl = streamUrl.replace(/\/;?$/, '');
    let streamData = {
        online: false,
        locutor: DEFAULT_CONFIG.fallback.locutor,
        programa: DEFAULT_CONFIG.fallback.programa,
        currentSong: '-',
        listeners: 0,
        bitrate: '-',
        serverTitle: DEFAULT_CONFIG.radioName,
        genre: 'Various'
    };

    // Tentar múltiplos endpoints em paralelo
    const endpoints = [
        { url: `${baseUrl}/7.html`, parser: parse7Html },
        { url: `${baseUrl}/stats?json=1`, parser: parseStatsJson },
        { url: `${baseUrl}/stats?sid=1&json=1`, parser: parseStatsJson },
        { url: `${baseUrl}/status-json.xsl`, parser: parseStatusJson },
        { url: `${baseUrl}/statistics`, parser: parseStatistics },
        { url: `${baseUrl}/index.html?sid=1`, parser: parseIndexHtml }
    ];

    // Fazer todas as requisições em paralelo
    const results = await Promise.allSettled(
        endpoints.map(async ({ url, parser }) => {
            try {
                const response = await fetch(url, {
                    timeout: 5000,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 Radio Status Checker'
                    }
                });
                
                if (!response.ok) return null;
                
                const contentType = response.headers.get('content-type');
                let data;
                
                if (contentType?.includes('json')) {
                    data = await response.json();
                } else {
                    data = await response.text();
                }
                
                return parser(data);
            } catch (error) {
                console.log(`Erro ao buscar ${url}:`, error.message);
                return null;
            }
        })
    );

    // Mesclar resultados válidos
    for (const result of results) {
        if (result.status === 'fulfilled' && result.value) {
            streamData = { ...streamData, ...result.value };
            streamData.online = true;
        }
    }

    // Se conseguiu dados do stream, tentar obter locutor/programa
    if (streamData.online) {
        // Tentar extrair do título da música ou do serverTitle
        const extracted = extractLocutorPrograma(streamData);
        if (extracted.locutor) streamData.locutor = extracted.locutor;
        if (extracted.programa) streamData.programa = extracted.programa;
        
        // Se ainda não tem locutor/programa, usar programação baseada em horário
        if (streamData.locutor === DEFAULT_CONFIG.fallback.locutor) {
            const scheduled = getScheduledProgram();
            streamData.locutor = scheduled.locutor;
            streamData.programa = scheduled.programa;
        }
    }

    return streamData;
}

// Parser para 7.html (formato HTML do Shoutcast)
function parse7Html(html) {
    if (!html || typeof html !== 'string') return null;
    
    const data = {};
    
    // Regex patterns para extrair dados
    const patterns = {
        listeners: /<body>(\d+),/i,
        status: /,(\d+),/i,
        peak: /,(\d+),/i,
        max: /,(\d+),/i,
        unique: /,(\d+),/i,
        bitrate: /,(\d+),/i,
        songTitle: /,([^<]+)<\/body>/i
    };
    
    const listenersMatch = html.match(patterns.listeners);
    const statusMatch = html.match(patterns.status);
    const bitrateMatch = html.match(patterns.bitrate);
    const songMatch = html.match(patterns.songTitle);
    
    if (listenersMatch) data.listeners = parseInt(listenersMatch[1]);
    if (statusMatch && statusMatch[1] === '1') data.online = true;
    if (bitrateMatch) data.bitrate = bitrateMatch[1];
    if (songMatch) data.currentSong = songMatch[1].trim();
    
    return Object.keys(data).length > 0 ? data : null;
}

// Parser para JSON stats
function parseStatsJson(json) {
    if (!json || typeof json !== 'object') return null;
    
    const data = {};
    
    // Tentar diferentes estruturas JSON
    if (json.streams && Array.isArray(json.streams) && json.streams[0]) {
        const stream = json.streams[0];
        data.listeners = stream.listeners || stream.currentlisteners || 0;
        data.bitrate = stream.bitrate || stream.audioBitrate;
        data.currentSong = stream.songtitle || stream.nowplaying?.songtitle;
        data.serverTitle = stream.servertitle;
        data.genre = stream.genre;
        data.online = stream.status === 1 || stream.streamstatus === 1;
    } else if (json.icestats) {
        // Formato Icecast
        const source = json.icestats.source;
        if (source) {
            data.listeners = source.listeners || 0;
            data.bitrate = source.bitrate;
            data.currentSong = source.title || source.artist;
            data.serverTitle = source.server_name;
            data.genre = source.genre;
            data.online = true;
        }
    } else {
        // Formato direto
        data.listeners = json.listeners || json.currentlisteners || 0;
        data.bitrate = json.bitrate;
        data.currentSong = json.songtitle || json.title;
        data.serverTitle = json.servertitle || json.name;
        data.genre = json.genre;
        data.online = json.status === 1 || json.streamstatus === 1;
    }
    
    return Object.keys(data).length > 0 ? data : null;
}

// Parser para status-json.xsl
function parseStatusJson(data) {
    if (typeof data === 'string') {
        try {
            data = JSON.parse(data);
        } catch {
            return null;
        }
    }
    
    return parseStatsJson(data);
}

// Parser para statistics (XML ou HTML)
function parseStatistics(data) {
    if (!data || typeof data !== 'string') return null;
    
    const result = {};
    
    // Tentar extrair como XML
    if (data.includes('<?xml')) {
        const parser = new xml2js.Parser({ explicitArray: false });
        try {
            parser.parseString(data, (err, parsed) => {
                if (!err && parsed) {
                    if (parsed.SHOUTCASTSERVER) {
                        result.listeners = parseInt(parsed.SHOUTCASTSERVER.CURRENTLISTENERS) || 0;
                        result.bitrate = parsed.SHOUTCASTSERVER.BITRATE;
                        result.currentSong = parsed.SHOUTCASTSERVER.SONGTITLE;
                        result.serverTitle = parsed.SHOUTCASTSERVER.SERVERTITLE;
                        result.genre = parsed.SHOUTCASTSERVER.SERVERGENRE;
                        result.online = true;
                    }
                }
            });
        } catch (e) {
            console.log('Erro ao parsear XML:', e.message);
        }
    }
    
    return Object.keys(result).length > 0 ? result : null;
}

// Parser para index.html
function parseIndexHtml(html) {
    if (!html || typeof html !== 'string') return null;
    
    const data = {};
    
    // Patterns para extrair dados do HTML
    const patterns = {
        currentSong: /Current Song:<\/td><td.*?>([^<]+)<\/td>/i,
        listeners: /Current Listeners:<\/td><td.*?>(\d+)/i,
        peakListeners: /Peak Listeners:<\/td><td.*?>(\d+)/i,
        serverTitle: /Stream Title:<\/td><td.*?>([^<]+)<\/td>/i,
        bitrate: /Bitrate:<\/td><td.*?>(\d+)/i
    };
    
    for (const [key, pattern] of Object.entries(patterns)) {
        const match = html.match(pattern);
        if (match) {
            if (key === 'listeners' || key === 'peakListeners' || key === 'bitrate') {
                data[key] = parseInt(match[1]);
            } else {
                data[key] = match[1].trim();
            }
        }
    }
    
    if (Object.keys(data).length > 0) data.online = true;
    
    return Object.keys(data).length > 0 ? data : null;
}

// Extrair locutor e programa do título ou outros campos
function extractLocutorPrograma(data) {
    const result = {
        locutor: null,
        programa: null
    };
    
    // Tentar extrair do currentSong
    // Formato comum: "Locutor - Programa - Música"
    if (data.currentSong && data.currentSong !== '-') {
        const parts = data.currentSong.split(' - ');
        
        // Se tem 3 partes ou mais, pode ser: Locutor - Programa - Música
        if (parts.length >= 3) {
            // Verificar se não é formato Artista - Música
            if (!isLikelyArtist(parts[0])) {
                result.locutor = parts[0].trim();
                result.programa = parts[1].trim();
            }
        }
    }
    
    // Tentar extrair do serverTitle
    if (!result.locutor && data.serverTitle) {
        // Formato: "Rádio Nome - Programa com Locutor"
        const titleParts = data.serverTitle.split(' - ');
        if (titleParts.length >= 2) {
            const programInfo = titleParts[titleParts.length - 1];
            
            // Extrair "com [Locutor]" ou "DJ [Nome]"
            const comMatch = programInfo.match(/com\s+(.+)/i);
            const djMatch = programInfo.match(/DJ\s+(.+)/i);
            
            if (comMatch) {
                result.locutor = comMatch[1].trim();
                result.programa = programInfo.replace(comMatch[0], '').trim();
            } else if (djMatch) {
                result.locutor = 'DJ ' + djMatch[1].trim();
                result.programa = programInfo.replace(djMatch[0], '').trim();
            } else if (titleParts.length === 2) {
                result.programa = programInfo.trim();
            }
        }
    }
    
    return result;
}

// Verificar se uma string parece ser nome de artista
function isLikelyArtist(str) {
    // Lista de indicadores comuns de artistas
    const artistIndicators = [
        'feat', 'ft.', 'vs', '&', 'and', 'DJ', 'MC',
        'remix', 'mix', 'edit', 'version'
    ];
    
    const lower = str.toLowerCase();
    return artistIndicators.some(indicator => lower.includes(indicator)) ||
           /^[A-Z0-9\s]+$/i.test(str); // Apenas letras/números (nome de artista típico)
}

// Obter programa baseado no horário atual
function getScheduledProgram() {
    // Ajustar para horário de Brasília (UTC-3)
    const now = new Date();
    const brazilOffset = -3;
    const localOffset = now.getTimezoneOffset() / 60;
    const hourOffset = brazilOffset - localOffset;
    
    now.setHours(now.getHours() + hourOffset);
    
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();
    const currentTime = currentHour * 60 + currentMinute;
    
    // Procurar na programação
    for (const [timeRange, info] of Object.entries(DEFAULT_CONFIG.defaultSchedule)) {
        const [start, end] = timeRange.split('-');
        const [startHour, startMin] = start.split(':').map(Number);
        const [endHour, endMin] = end.split(':').map(Number);
        
        const startTime = startHour * 60 + startMin;
        let endTime = endHour * 60 + endMin;
        
        // Ajustar para períodos que cruzam meia-noite
        if (endTime <= startTime) {
            endTime += 24 * 60;
        }
        
        let adjustedCurrentTime = currentTime;
        if (currentTime < startTime && endTime > 24 * 60) {
            adjustedCurrentTime += 24 * 60;
        }
        
        if (adjustedCurrentTime >= startTime && adjustedCurrentTime < endTime) {
            return info;
        }
    }
    
    return DEFAULT_CONFIG.fallback;
}
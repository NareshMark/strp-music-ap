const express = require('express');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

let cachedClientId = null;
let clientIdFetchedAt = 0;

// Maps: id -> clean title, id -> { progUrl, hlsUrl, durationMs, title }
const ytTitleCache = new Map();
const scTrackCache = new Map();

// Optional YouTube cookies from env var (YT_COOKIES) for yt-dlp on cloud hosts
let cookiesFilePath = null;
if (process.env.YT_COOKIES && process.env.YT_COOKIES.trim().length > 0) {
    try {
        cookiesFilePath = path.join('/tmp', 'yt-cookies.txt');
        fs.writeFileSync(cookiesFilePath, process.env.YT_COOKIES, 'utf8');
        console.log('Loaded YT_COOKIES into', cookiesFilePath);
    } catch (e) {
        console.warn('Failed to write YT_COOKIES:', e.message);
        cookiesFilePath = null;
    }
}

app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - start}ms)`);
    });
    next();
});

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function formatDurationMs(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function sanitizeTitle(raw, maxLen = 54) {
    const clean = String(raw || 'Unknown')
        .replace(/[|\r\n~]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return clean.slice(0, maxLen) || 'Unknown';
}

function extractYouTubeId(input) {
    const str = String(input || '').trim();
    if (!str) return null;

    // 1. Standard URL parsing (handles ?list=...&v=ID, music.youtube.com, m.youtube.com, etc.)
    try {
        const withProto = /^https?:\/\//i.test(str) ? str : `https://${str}`;
        const u = new URL(withProto);
        const host = u.hostname.replace(/^(www\.|m\.|music\.)/i, '').toLowerCase();
        if (host === 'youtu.be') {
            const id = u.pathname.replace(/^\/+/, '').split('/')[0];
            if (/^[a-zA-Z0-9_-]{11}$/.test(id)) return id;
        }
        if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
            const v = u.searchParams.get('v');
            if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
            const pathMatch = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/);
            if (pathMatch) return pathMatch[1];
        }
    } catch {
        // Fall through to regex
    }

    // 2. Fallback regex for partial URLs inside text
    const m = str.match(/(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
    return m ? m[1] : null;
}

app.get('/', (req, res) => {
    res.send('STRP Music API is running! (Verified Search + YouTube URL Playback)');
});

app.get('/health', (req, res) => {
    res.json({
        ok: true,
        uptimeSec: Math.floor(process.uptime()),
        scClientCached: Boolean(cachedClientId),
        rapidApiConfigured: Boolean((process.env.RAPIDAPI_KEY || '').trim()),
        cookiesLoaded: Boolean(cookiesFilePath)
    });
});

// ============================================================
// 1. SoundCloud Client & Verified Playable Track Search
// ============================================================
async function getScClientId(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedClientId && now - clientIdFetchedAt < 6 * 3600 * 1000) {
        return cachedClientId;
    }
    const htmlResp = await fetchWithTimeout('https://soundcloud.com', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    }, 8000);
    if (!htmlResp.ok) throw new Error(`SoundCloud home HTTP ${htmlResp.status}`);
    const html = await htmlResp.text();
    const matches = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map((m) => m[0]);
    for (let i = matches.length - 1; i >= Math.max(0, matches.length - 6); i--) {
        try {
            const jsResp = await fetchWithTimeout(matches[i], {}, 8000);
            if (!jsResp.ok) continue;
            const js = await jsResp.text();
            const cidMatch = js.match(/client_id:"([a-zA-Z0-9]{20,40})"/);
            if (cidMatch) {
                cachedClientId = cidMatch[1];
                clientIdFetchedAt = now;
                return cachedClientId;
            }
        } catch {}
    }
    throw new Error('Could not extract SoundCloud client_id');
}

async function scFetchJson(url, timeoutMs = 8000) {
    let cid = await getScClientId(false);
    const sep = url.includes('?') ? '&' : '?';
    let resp = await fetchWithTimeout(`${url}${sep}client_id=${cid}`, {}, timeoutMs);
    if (resp.status === 401 || resp.status === 403) {
        cid = await getScClientId(true);
        resp = await fetchWithTimeout(`${url}${sep}client_id=${cid}`, {}, timeoutMs);
    }
    if (!resp.ok) throw new Error(`SoundCloud API HTTP ${resp.status}`);
    return resp.json();
}

function getTranscodings(track) {
    const trans = (track && track.media && Array.isArray(track.media.transcodings))
        ? track.media.transcodings
        : [];
    const prog = trans.find((t) => t.format && t.format.protocol === 'progressive' && !t.snipped) || null;
    const hls = trans.find((t) => t.format && t.format.protocol === 'hls' && !t.snipped) || null;
    return {
        progUrl: prog ? prog.url : null,
        hlsUrl: hls ? hls.url : null
    };
}

function isPlayableScTrack(track) {
    if (!track || !track.id) return false;
    if (track.policy === 'SNIP' || track.policy === 'BLOCK') return false;
    if (typeof track.duration === 'number' && track.duration < 30000) return false;
    const { progUrl, hlsUrl } = getTranscodings(track);
    return Boolean(progUrl || hlsUrl);
}

async function verifyScTrackResolvable(entry) {
    const targetUrl = entry.progUrl || entry.hlsUrl;
    if (!targetUrl) return false;
    try {
        const resolved = await scFetchJson(targetUrl, 4000);
        return Boolean(resolved && resolved.url);
    } catch {
        return false;
    }
}

async function searchPlayableSoundCloud(query, maxResults = 10) {
    const data = await scFetchJson(
        `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&limit=25`,
        8000
    );
    const candidates = (data.collection || []).filter(isPlayableScTrack);
    if (candidates.length === 0) return [];

    // Prefer progressive MP3 tracks first, then regular songs (<= 15 mins) over hour-long jukeboxes
    candidates.sort((a, b) => {
        const ta = getTranscodings(a);
        const tb = getTranscodings(b);
        const progDiff = (tb.progUrl ? 1 : 0) - (ta.progUrl ? 1 : 0);
        if (progDiff !== 0) return progDiff;
        const aIsLong = (a.duration || 0) > 15 * 60 * 1000 ? 1 : 0;
        const bIsLong = (b.duration || 0) > 15 * 60 * 1000 ? 1 : 0;
        return aIsLong - bIsLong;
    });

    // Verify candidates in parallel so ONLY genuinely working songs are returned
    const topBatch = candidates.slice(0, 15);
    const checks = await Promise.all(topBatch.map(async (track) => {
        const trans = getTranscodings(track);
        const entry = {
            progUrl: trans.progUrl,
            hlsUrl: trans.hlsUrl,
            durationMs: track.duration || 0,
            title: track.title || 'Unknown'
        };
        const ok = await verifyScTrackResolvable(entry);
        return ok ? { track, entry } : null;
    }));

    const verified = checks.filter(Boolean).slice(0, maxResults);
    const lines = [];
    for (const { track, entry } of verified) {
        const id = `sc_${track.id}`;
        scTrackCache.set(id, entry);
        const dur = formatDurationMs(track.duration);
        const title = sanitizeTitle(track.title, 54);
        lines.push(`${title} (${dur})|${id}`);
    }
    return lines;
}

function cleanTitleWords(title) {
    return String(title || '')
        .toLowerCase()
        .replace(/\(.*?\)|\[.*?\]/g, ' ')
        .replace(/\b(official|video|song|lyric|lyrics|lyrical|full|hd|4k|audio|tamil|movie|status|whatsapp|feat|ft|music|from|promo|single|teaser|trailer)\b/g, ' ')
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .filter((w) => w.length >= 2);
}

async function findSoundCloudMatch(title) {
    const words = cleanTitleWords(title);
    const queries = [
        words.slice(0, 6).join(' '),
        words.slice(0, 4).join(' '),
        words.slice(0, 2).join(' ')
    ].filter((q, idx, arr) => q.length >= 2 && arr.indexOf(q) === idx);

    for (const q of queries) {
        try {
            const data = await scFetchJson(
                `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&limit=15`,
                7000
            );
            const tracks = (data.collection || []).filter(isPlayableScTrack);
            if (tracks.length === 0) continue;

            // Score by keyword overlap and prefer progressive streams
            const targetSet = new Set(words);
            let best = null;
            let bestScore = -1;
            for (const t of tracks) {
                const tWords = cleanTitleWords(t.title);
                let overlap = 0;
                for (const w of tWords) {
                    if (targetSet.has(w)) overlap++;
                }
                const trans = getTranscodings(t);
                const score = overlap * 10 + (trans.progUrl ? 3 : 0) + ((t.duration || 0) <= 10 * 60 * 1000 ? 1 : 0);
                if (score > bestScore) {
                    bestScore = score;
                    best = { trans, t };
                }
            }

            if (best) {
                const entry = {
                    progUrl: best.trans.progUrl,
                    hlsUrl: best.trans.hlsUrl,
                    durationMs: best.t.duration || 0,
                    title: best.t.title || title
                };
                if (await verifyScTrackResolvable(entry)) {
                    return entry;
                }
            }
        } catch {}
    }
    return null;
}

// ============================================================
// 2. YouTube oEmbed + yt-dlp Audio Extractor
// ============================================================
async function getYouTubeTitle(ytId) {
    const cached = ytTitleCache.get(ytId);
    if (cached) return cached;
    try {
        const oe = await fetchWithTimeout(
            `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${ytId}&format=json`,
            {},
            5000
        );
        if (oe.ok) {
            const j = await oe.json();
            if (j && j.title) {
                ytTitleCache.set(ytId, j.title);
                return j.title;
            }
        }
    } catch {}
    return null;
}

// Cache of resolved YouTube direct audio URLs: ytId -> { url, expiresAt }
const ytUrlCache = new Map();

function resolveYouTubeWithYtDlp(ytId, timeoutMs = 8000) {
    const cached = ytUrlCache.get(ytId);
    if (cached && cached.expiresAt > Date.now()) {
        return Promise.resolve(cached.url);
    }

    return new Promise((resolve) => {
        const args = [
            '-f', 'bestaudio[ext=m4a]/bestaudio/best',
            '--no-playlist',
            '--no-warnings',
            '--force-ipv4',
            '--socket-timeout', '5',
            '--extractor-args', 'youtube:player_client=android,ios,web',
            '-g',
            `https://www.youtube.com/watch?v=${ytId}`
        ];
        if (cookiesFilePath && fs.existsSync(cookiesFilePath)) {
            args.unshift('--cookies', cookiesFilePath);
        }

        let out = '';
        let errOut = '';
        let done = false;

        const child = spawn('yt-dlp', args);
        const timer = setTimeout(() => {
            if (!done) {
                done = true;
                try { child.kill('SIGKILL'); } catch {}
                console.warn(`yt-dlp timed out for ${ytId}`);
                resolve(null);
            }
        }, timeoutMs);

        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { errOut += d.toString(); });

        child.on('error', (err) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                console.warn('yt-dlp spawn error:', err.message);
                resolve(null);
            }
        });

        child.on('close', (code) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                const streamUrl = out.trim().split(/\r?\n/)[0];
                if (code === 0 && streamUrl && /^https?:\/\//i.test(streamUrl)) {
                    ytUrlCache.set(ytId, { url: streamUrl, expiresAt: Date.now() + 2 * 3600 * 1000 });
                    resolve(streamUrl);
                } else {
                    if (errOut.trim()) {
                        console.warn(`yt-dlp failed for ${ytId}:`, errOut.trim().slice(0, 200));
                    }
                    resolve(null);
                }
            }
        });
    });
}

// ============================================================
// 3. FFmpeg MP3 Streamer (Clean Shutdown & Error Handling)
// ============================================================
function streamFfmpeg(req, res, inputUrl, seekSec = 0) {
    if (res.headersSent) return;
    res.status(200);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('icy-name', 'STRP Music');
    res.flushHeaders();

    const args = ['-loglevel', 'error'];
    if (seekSec > 0) args.push('-ss', String(seekSec));
    args.push(
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-analyzeduration', '200000',
        '-probesize', '65536',
        '-i', inputUrl,
        '-f', 'mp3',
        '-ab', '128k',
        '-ar', '44100',
        '-vn',
        'pipe:1'
    );

    const ffmpeg = spawn('ffmpeg', args);
    const cleanup = () => {
        try {
            if (!ffmpeg.killed) ffmpeg.kill('SIGKILL');
        } catch {}
    };

    ffmpeg.stdout.pipe(res);
    ffmpeg.stderr.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) console.warn('ffmpeg:', msg.slice(0, 200));
    });
    ffmpeg.on('error', (err) => {
        console.error('ffmpeg spawn error:', err.message);
        cleanup();
        if (!res.writableEnded) res.end();
    });
    ffmpeg.on('close', () => {
        if (!res.writableEnded) res.end();
    });

    req.on('close', cleanup);
    res.on('close', cleanup);
}

function parseIsoDuration(iso) {
    if (!iso || iso === 'P0D') return { text: 'LIVE', sec: 0 };
    const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!match) return { text: 'LIVE', sec: 0 };
    const h = parseInt(match[1] || '0', 10);
    const m = parseInt(match[2] || '0', 10);
    const s = parseInt(match[3] || '0', 10);
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
    const sec = h * 3600 + m * 60 + s;
    return { text: h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`, sec };
}

function parseTextDurationSec(durText) {
    const parts = String(durText || '').split(':').map((x) => parseInt(x, 10));
    if (parts.some(Number.isNaN)) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
}

async function searchYouTube(query, limit = 10) {
    const apiKey = (process.env.YOUTUBE_API_KEY || '').trim();
    if (apiKey) {
        const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=15&q=${encodeURIComponent(query)}&key=${encodeURIComponent(apiKey)}`;
        const resp = await fetchWithTimeout(searchUrl, {}, 8000);
        const data = await resp.json();
        if (!resp.ok) {
            throw new Error(`YouTube Data API error: ${data?.error?.message || `HTTP ${resp.status}`}`);
        }
        const items = (data.items || []).filter((item) => item.id && item.id.videoId);
        if (items.length === 0) return [];

        const ids = items.map((item) => item.id.videoId).join(',');
        const durMap = new Map();
        try {
            const vResp = await fetchWithTimeout(
                `https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${encodeURIComponent(ids)}&key=${encodeURIComponent(apiKey)}`,
                {},
                6000
            );
            if (vResp.ok) {
                const vData = await vResp.json();
                for (const v of vData.items || []) {
                    durMap.set(v.id, parseIsoDuration(v.contentDetails?.duration));
                }
            }
        } catch {}

        const mapped = items.map((item) => {
            const videoId = item.id.videoId;
            const rawTitle = item.snippet?.title || 'Unknown';
            const dur = durMap.get(videoId) || { text: 'LIVE', sec: 0 };
            ytTitleCache.set(videoId, rawTitle);
            return {
                id: videoId,
                title: sanitizeTitle(rawTitle, 54),
                durText: dur.text,
                sec: dur.sec
            };
        });
        const normal = mapped.filter((v) => v.sec > 30 && v.sec <= 900);
        const picked = (normal.length >= 3 ? normal : mapped).slice(0, limit);
        return picked.map((v) => `${v.title} (${v.durText})|${v.id}`);
    }

    const resp = await fetchWithTimeout('https://www.youtube.com/youtubei/v1/search', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify({
            context: {
                client: {
                    clientName: 'WEB',
                    clientVersion: '2.20240726.00.00',
                    hl: 'en',
                    gl: 'IN'
                }
            },
            query
        })
    }, 8000);

    if (!resp.ok) throw new Error(`YT search HTTP ${resp.status}`);
    const data = await resp.json();

    const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const items = [];
    for (const sec of sections) {
        const list = sec?.itemSectionRenderer?.contents || [];
        for (const entry of list) {
            if (entry.videoRenderer && entry.videoRenderer.videoId) {
                items.push(entry.videoRenderer);
            }
        }
    }

    const mapped = items.map((v) => {
        const rawTitle = (v.title?.runs || []).map((r) => r.text).join('') || 'Unknown';
        const durText = v.lengthText?.simpleText || 'LIVE';
        const sec = parseTextDurationSec(durText);
        ytTitleCache.set(v.videoId, rawTitle);
        return {
            id: v.videoId,
            title: sanitizeTitle(rawTitle, 54),
            durText,
            sec
        };
    });

    const normal = mapped.filter((v) => v.sec > 30 && v.sec <= 900);
    const picked = (normal.length >= 3 ? normal : mapped).slice(0, limit);
    return picked.map((v) => `${v.title} (${v.durText})|${v.id}`);
}

// ============================================================
// 4. Routes: /search, /stream, /play/:id
// ============================================================
app.get('/search', async (req, res) => {
    const query = String(req.query.q || '').trim();
    if (!query) return res.status(400).send('ERR|Missing query');

    try {
        // Direct YouTube URL -> return immediately for direct playback
        const ytId = extractYouTubeId(query);
        if (ytId) {
            const title = (await getYouTubeTitle(ytId)) || ytId;
            const cleanTitle = sanitizeTitle(title, 54);
            // Pre-warm yt-dlp URL & SoundCloud fallback in background
            resolveYouTubeWithYtDlp(ytId, 8000).catch(() => {});
            if (!scTrackCache.has(ytId) && title !== ytId) {
                findSoundCloudMatch(title).then((entry) => {
                    if (entry) scTrackCache.set(ytId, entry);
                }).catch(() => {});
            }
            return res.type('text/plain').send(`${cleanTitle} (YT)|${ytId}`);
        }

        // Song search -> YouTube songs (played via RapidAPI 302 redirect, with SoundCloud fallback)
        let lines = [];
        try {
            lines = await searchYouTube(query, 10);
        } catch (ytErr) {
            console.warn('YouTube search failed, falling back to SoundCloud:', ytErr.message);
        }
        if (lines.length === 0) {
            lines = await searchPlayableSoundCloud(query, 10);
        }
        if (lines.length === 0) return res.type('text/plain').send('NONE');
        return res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        return res.status(500).send('ERR|Search failed');
    }
});

async function streamScEntry(entry, seekSec, req, res) {
    if (entry.progUrl) {
        const resolved = await scFetchJson(entry.progUrl, 6000);
        if (resolved && resolved.url) {
            if (seekSec > 0) {
                streamFfmpeg(req, res, resolved.url, seekSec);
                return true;
            }
            const upstream = await fetchWithTimeout(resolved.url, {
                headers: req.headers.range ? { Range: req.headers.range } : {}
            }, 10000);
            if (upstream.ok && upstream.body) {
                res.status(upstream.status);
                res.setHeader('Content-Type', 'audio/mpeg');
                const len = upstream.headers.get('content-length');
                if (len) res.setHeader('Content-Length', len);
                const cr = upstream.headers.get('content-range');
                if (cr) res.setHeader('Content-Range', cr);
                res.setHeader('Accept-Ranges', 'bytes');

                const nodeStream = Readable.fromWeb(upstream.body);
                nodeStream.pipe(res);
                req.on('close', () => nodeStream.destroy());
                res.on('close', () => nodeStream.destroy());
                return true;
            }
        }
    }

    if (entry.hlsUrl) {
        const resolved = await scFetchJson(entry.hlsUrl, 6000);
        if (resolved && resolved.url) {
            streamFfmpeg(req, res, resolved.url, seekSec);
            return true;
        }
    }

    return false;
}

// id -> { url, expiresAt }
const ytRapidCache = new Map();

async function resolveYouTubeWithRapidApi(id, rapidKey) {
    const cached = ytRapidCache.get(id);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.url;
    }

    // Primary: youtube-info-download-api.p.rapidapi.com
    try {
        const ytUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
        const startResp = await fetchWithTimeout(
            `https://youtube-info-download-api.p.rapidapi.com/ajax/download.php?format=mp3&url=${encodeURIComponent(ytUrl)}`,
            {
                headers: {
                    'x-rapidapi-key': rapidKey,
                    'x-rapidapi-host': 'youtube-info-download-api.p.rapidapi.com'
                }
            },
            7000
        );
        const startData = await startResp.json();
        if (startData && startData.success && startData.progress_url) {
            for (let attempt = 0; attempt < 10; attempt++) {
                const progResp = await fetchWithTimeout(startData.progress_url, {}, 5000);
                const prog = await progResp.json();
                if (prog && prog.success === 1 && prog.download_url) {
                    ytRapidCache.set(id, { url: prog.download_url, expiresAt: Date.now() + 20 * 60 * 1000 });
                    return prog.download_url;
                }
                if (prog && prog.text && /error|fail/i.test(prog.text)) {
                    break;
                }
                await new Promise((r) => setTimeout(r, 800));
            }
            console.warn('RapidAPI info-download did not finish in time for', id);
        } else {
            console.warn('RapidAPI info-download failed:', startData?.message || startData?.text || startResp.status);
        }
    } catch (e) {
        console.warn('RapidAPI info-download error:', e.message);
    }

    // Secondary: youtube-mp36.p.rapidapi.com
    try {
        const apiResp = await fetchWithTimeout(
            `https://youtube-mp36.p.rapidapi.com/dl?id=${encodeURIComponent(id)}`,
            {
                headers: {
                    'x-rapidapi-key': rapidKey,
                    'x-rapidapi-host': 'youtube-mp36.p.rapidapi.com'
                }
            },
            6000
        );
        const data = await apiResp.json();
        if (data && data.status === 'ok' && data.link) {
            ytRapidCache.set(id, { url: data.link, expiresAt: Date.now() + 20 * 60 * 1000 });
            return data.link;
        }
        console.warn('RapidAPI mp36 failed:', data?.message || data?.msg || data?.status);
    } catch (e) {
        console.warn('RapidAPI mp36 error:', e.message);
    }
    return null;
}

async function handleStream(rawId, req, res) {
    const id = String(rawId || '').replace(/\.mp3$/i, '').trim();
    const seekSec = Math.max(0, parseInt(req.query.t || '0', 10) || 0);
    if (!/^[a-zA-Z0-9_-]{4,24}$/.test(id)) {
        return res.status(400).send('Invalid song ID');
    }

    // Case A: Direct SoundCloud track ID (sc_123456789)
    if (id.startsWith('sc_')) {
        const numericId = id.slice(3);
        if (!/^\d+$/.test(numericId)) {
            return res.status(400).send('Invalid SoundCloud track ID');
        }
        let entry = scTrackCache.get(id);
        if (!entry) {
            // Survives server restarts / saved playlists!
            const track = await scFetchJson(`https://api-v2.soundcloud.com/tracks/${numericId}`, 6000);
            if (!isPlayableScTrack(track)) {
                return res.status(404).send('Track is no longer playable');
            }
            const trans = getTranscodings(track);
            entry = {
                progUrl: trans.progUrl,
                hlsUrl: trans.hlsUrl,
                durationMs: track.duration || 0,
                title: track.title || id
            };
            scTrackCache.set(id, entry);
        }
        const streamed = await streamScEntry(entry, seekSec, req, res);
        if (!streamed && !res.headersSent) {
            return res.status(404).send('No playable SoundCloud audio found');
        }
        return;
    }

    // Case B: YouTube Video ID (11 chars)
    // Tier 1: RapidAPI (fast 302 redirect when RAPIDAPI_KEY is valid, cached 20 mins)
    const rapidKey = (process.env.RAPIDAPI_KEY || '').trim();
    if (rapidKey) {
        const rapidUrl = await resolveYouTubeWithRapidApi(id, rapidKey);
        if (rapidUrl) {
            if (seekSec > 0) {
                streamFfmpeg(req, res, rapidUrl, seekSec);
                return;
            }
            return res.redirect(302, rapidUrl);
        }
    }

    // Tier 2: yt-dlp direct YouTube audio stream (fast 8s timeout)
    const ytDirectUrl = await resolveYouTubeWithYtDlp(id, 8000);
    if (ytDirectUrl) {
        streamFfmpeg(req, res, ytDirectUrl, seekSec);
        return;
    }

    // Tier 3: Smart SoundCloud match fallback by YouTube title
    let entry = scTrackCache.get(id);
    if (!entry) {
        const title = await getYouTubeTitle(id);
        if (title) {
            entry = await findSoundCloudMatch(title);
            if (entry) scTrackCache.set(id, entry);
        }
    }
    if (entry) {
        const streamed = await streamScEntry(entry, seekSec, req, res);
        if (streamed) return;
    }

    if (!res.headersSent) {
        res.status(404).send('No playable stream found for this YouTube video');
    }
}

app.get('/stream', (req, res) => {
    handleStream(req.query.id, req, res).catch((err) => {
        console.error('Stream error:', err.message);
        if (!res.headersSent) res.status(500).send('Stream error');
    });
});

app.get('/play/:id', (req, res) => {
    handleStream(req.params.id, req, res).catch((err) => {
        console.error('Play error:', err.message);
        if (!res.headersSent) res.status(500).send('Stream error');
    });
});

getScClientId().catch((e) => console.error('Initial SC client_id error:', e.message));

app.listen(PORT, '0.0.0.0', () => {
    console.log(`STRP Music API running on port ${PORT}`);
});

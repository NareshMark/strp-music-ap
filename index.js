const express = require('express');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

let cachedClientId = null;
let clientIdFetchedAt = 0;

// Maps: videoId -> clean song title, scId -> { progUrl, hlsUrl }
const ytTitleCache = new Map();
const scTrackCache = new Map();

app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - start}ms)`);
    });
    next();
});

app.get('/', (req, res) => {
    res.send('STRP Music API (Free & Unlimited) is running!');
});

// 1. Free Unlimited YouTube Search (No API key, No quota)
async function searchYouTube(query) {
    const resp = await fetch('https://www.youtube.com/youtubei/v1/search', {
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
    });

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

    return items.slice(0, 10).map((v) => {
        const rawTitle = (v.title?.runs || []).map((r) => r.text).join('') || 'Unknown';
        const cleanTitle = rawTitle.replace(/[|\r\n~]/g, ' ').slice(0, 62);
        const dur = v.lengthText?.simpleText || 'LIVE';
        ytTitleCache.set(v.videoId, rawTitle);
        return `${cleanTitle} (${dur})|${v.videoId}`;
    });
}

// 2. Free Unlimited SoundCloud Client & Streamer (No API key, No quota)
async function getScClientId(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedClientId && now - clientIdFetchedAt < 6 * 3600 * 1000) {
        return cachedClientId;
    }
    const htmlResp = await fetch('https://soundcloud.com', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    const html = await htmlResp.text();
    const matches = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map((m) => m[0]);
    for (let i = matches.length - 1; i >= Math.max(0, matches.length - 6); i--) {
        const jsResp = await fetch(matches[i]);
        const js = await jsResp.text();
        const cidMatch = js.match(/client_id:"([a-zA-Z0-9]{20,40})"/);
        if (cidMatch) {
            cachedClientId = cidMatch[1];
            clientIdFetchedAt = now;
            return cachedClientId;
        }
    }
    throw new Error('Could not extract SoundCloud client_id');
}

async function scFetchJson(url) {
    let cid = await getScClientId(false);
    const sep = url.includes('?') ? '&' : '?';
    let resp = await fetch(`${url}${sep}client_id=${cid}`);
    if (resp.status === 401 || resp.status === 403) {
        cid = await getScClientId(true);
        resp = await fetch(`${url}${sep}client_id=${cid}`);
    }
    if (!resp.ok) throw new Error(`SoundCloud API HTTP ${resp.status}`);
    return resp.json();
}

function getTranscodings(track) {
    const trans = (track.media && track.media.transcodings) || [];
    const prog = trans.find((t) => t.format && t.format.protocol === 'progressive' && !t.snipped)
        || trans.find((t) => t.format && t.format.protocol === 'progressive');
    const hls = trans.find((t) => t.format && t.format.protocol === 'hls' && !t.snipped)
        || trans.find((t) => t.format && t.format.protocol === 'hls');
    return { progUrl: prog ? prog.url : null, hlsUrl: hls ? hls.url : null };
}

async function findSoundCloudMatch(title) {
    const cleanQuery = title
        .replace(/\(.*?\)|\[.*?\]/g, ' ')
        .replace(/official|video|song|lyric|lyrics|full|hd|4k|audio/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);

    const data = await scFetchJson(
        `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleanQuery || title)}&limit=10`
    );
    const tracks = (data.collection || []).filter(
        (t) => t.media && Array.isArray(t.media.transcodings) && t.media.transcodings.length > 0
    );
    const full = tracks.find((t) => t.policy !== 'SNIP' && t.duration > 35000) || tracks[0];
    return full ? getTranscodings(full) : null;
}

function extractYouTubeId(input) {
    const m = input.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
    return m ? m[1] : null;
}

app.get('/search', async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) return res.status(400).send('ERR|Missing query');

    try {
        const ytId = extractYouTubeId(query);
        if (ytId) {
            let title = ytId;
            try {
                const oe = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${ytId}&format=json`);
                if (oe.ok) {
                    const j = await oe.json();
                    if (j.title) title = j.title;
                }
            } catch {}
            ytTitleCache.set(ytId, title);
            const cleanTitle = title.replace(/[|\r\n~]/g, ' ').slice(0, 62);
            return res.type('text/plain').send(`${cleanTitle} (YT)|${ytId}`);
        }

        const lines = await searchYouTube(query);
        if (lines.length === 0) return res.send('NONE');
        res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).send('ERR|Search failed');
    }
});

async function handleStream(rawId, req, res) {
    const id = String(rawId || '').replace(/\.mp3$/i, '').trim();
    if (!/^[a-zA-Z0-9_-]{4,20}$/.test(id)) {
        return res.status(400).send('Invalid song ID');
    }

    let entry = scTrackCache.get(id);
    if (!entry) {
        const title = ytTitleCache.get(id) || id;
        entry = await findSoundCloudMatch(title);
        if (entry) scTrackCache.set(id, entry);
    }

    if (!entry) {
        return res.status(404).send('No playable stream found');
    }

    if (entry.progUrl) {
        const resolved = await scFetchJson(entry.progUrl);
        if (resolved && resolved.url) {
            const upstream = await fetch(resolved.url, {
                headers: req.headers.range ? { Range: req.headers.range } : {}
            });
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
                return;
            }
        }
    }

    if (entry.hlsUrl) {
        const resolved = await scFetchJson(entry.hlsUrl);
        if (!resolved || !resolved.url) {
            return res.status(502).send('Stream URL unavailable');
        }

        res.status(200);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('icy-name', 'STRP Music');
        res.flushHeaders();

        const ffmpeg = spawn('ffmpeg', [
            '-fflags', '+nobuffer',
            '-flags', 'low_delay',
            '-analyzeduration', '200000',
            '-probesize', '32768',
            '-i', resolved.url,
            '-f', 'mp3',
            '-ab', '128k',
            '-vn',
            'pipe:1'
        ]);

        ffmpeg.stdout.pipe(res);
        ffmpeg.stderr.on('data', () => {});
        req.on('close', () => ffmpeg.kill('SIGKILL'));
        return;
    }

    res.status(404).send('No playable audio found');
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
    console.log(`STRP Music API (Free & Unlimited) running on port ${PORT}`);
});

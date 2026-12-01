const express = require('express');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

let cachedClientId = null;
let clientIdFetchedAt = 0;

// id -> { progUrl, hlsUrl }
const scTrackCache = new Map();

function formatDuration(ms) {
    const s = Math.floor((Number(ms) || 0) / 1000);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' : ''}${r}`;
}

async function getClientId(forceRefresh = false) {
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
    let cid = await getClientId(false);
    const sep = url.includes('?') ? '&' : '?';
    let resp = await fetch(`${url}${sep}client_id=${cid}`);
    if (resp.status === 401 || resp.status === 403) {
        cid = await getClientId(true);
        resp = await fetch(`${url}${sep}client_id=${cid}`);
    }
    if (!resp.ok) {
        throw new Error(`SoundCloud API HTTP ${resp.status}`);
    }
    return resp.json();
}

function saveTrackTranscodings(track) {
    const id = String(track.id);
    const trans = (track.media && track.media.transcodings) || [];
    const prog = trans.find((t) => t.format && t.format.protocol === 'progressive' && !t.snipped)
        || trans.find((t) => t.format && t.format.protocol === 'progressive');
    const hls = trans.find((t) => t.format && t.format.protocol === 'hls' && !t.snipped)
        || trans.find((t) => t.format && t.format.protocol === 'hls');

    const entry = {
        progUrl: prog ? prog.url : null,
        hlsUrl: hls ? hls.url : null
    };
    scTrackCache.set(id, entry);
    return entry;
}

app.get('/', (req, res) => res.send('STRP Music API (Fast SoundCloud) is running!'));

// Fast search via SoundCloud API v2 (~300-500ms, no Python subprocess)
app.get('/search', async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) {
        return res.status(400).send('ERR|Missing query');
    }

    try {
        const data = await scFetchJson(
            `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&limit=25`
        );
        const all = (data.collection || []).filter(
            (t) => t.media && Array.isArray(t.media.transcodings) && t.media.transcodings.length > 0
        );

        // Prefer full tracks (policy !== 'SNIP') over 30s previews
        const fullTracks = all.filter((t) => t.policy !== 'SNIP' && t.duration > 35000);
        const picked = (fullTracks.length >= 3 ? fullTracks : all).slice(0, 10);

        if (picked.length === 0) {
            return res.send('NONE');
        }

        const lines = picked.map((t) => {
            saveTrackTranscodings(t);
            const title = (t.title || 'Unknown')
                .replace(/[|\r\n~]/g, ' ')
                .slice(0, 64);
            return `${title} (${formatDuration(t.duration)})|${t.id}`;
        });

        res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).send('ERR|Search failed');
    }
});

app.get('/test', async (req, res) => {
    const start = Date.now();
    try {
        const data = await scFetchJson(
            `https://api-v2.soundcloud.com/search/tracks?q=kanave+kanave+anirudh&limit=5`
        );
        const t = (data.collection || [])[0];
        if (!t) return res.send('No tracks');
        const entry = saveTrackTranscodings(t);
        const target = entry.progUrl || entry.hlsUrl;
        const resolved = target ? await scFetchJson(target) : null;
        res.type('text/plain').send(
            `elapsedMs=${Date.now() - start}\nid=${t.id}\ntitle=${t.title}\nhasProg=${!!entry.progUrl}\nhasHls=${!!entry.hlsUrl}\nstreamUrl=${resolved ? resolved.url : 'none'}`
        );
    } catch (err) {
        res.type('text/plain').send(`ERR (${Date.now() - start}ms): ${err.message}`);
    }
});

async function handleStream(rawId, req, res) {
    const id = String(rawId || '').replace(/^sc_/, '').replace(/\.mp3$/i, '').trim();
    if (!/^\d{4,15}$/.test(id)) {
        return res.status(400).send('Invalid track ID');
    }

    let entry = scTrackCache.get(id);
    if (!entry) {
        const track = await scFetchJson(`https://api-v2.soundcloud.com/tracks/${id}`);
        entry = saveTrackTranscodings(track);
    }

    // 1. Progressive MP3 (fastest, includes Content-Length & Range support)
    if (entry.progUrl) {
        const resolved = await scFetchJson(entry.progUrl);
        if (resolved && resolved.url) {
            const upstream = await fetch(resolved.url, {
                headers: req.headers.range ? { Range: req.headers.range } : {}
            });
            if (upstream.ok && upstream.body) {
                res.status(upstream.status);
                res.setHeader('Content-Type', 'audio/mpeg');
                res.setHeader('Content-Disposition', 'inline; filename="music.mp3"');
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

    // 2. HLS (.m3u8) -> immediate headers + low-latency ffmpeg MP3 transcoding (no yt-dlp!)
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

        req.on('close', () => {
            ffmpeg.kill('SIGKILL');
        });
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

// Warm up SoundCloud client_id on startup
getClientId().catch((e) => console.error('Initial client_id error:', e.message));

app.listen(PORT, '0.0.0.0', () => {
    console.log(`STRP Music API running on port ${PORT}`);
});

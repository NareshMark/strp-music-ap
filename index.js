const express = require('express');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

// id -> clean title (for fallback if needed)
const ytTitleCache = new Map();

const VR_HEADERS = {
    'Content-Type': 'application/json',
    'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3; Build/SQ3A.220605.009.A1; Cronet/132.0.6808.3)'
};

app.get('/', (req, res) => res.send('STRP Music API (YouTube) is running!'));

// 1. Fast YouTube Search via Innertube WEB API (~300ms)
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

// 2. Fast YouTube Audio URL via Innertube ANDROID_VR (plus optional YOUTUBE_COOKIE)
async function getYouTubeAudioUrl(videoId) {
    const clients = [
        {
            name: 'ANDROID_VR',
            headers: VR_HEADERS,
            client: {
                clientName: 'ANDROID_VR',
                clientVersion: '1.60.19',
                androidSdkVersion: 32,
                hl: 'en',
                gl: 'IN'
            }
        },
        {
            name: 'IOS',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)'
            },
            client: {
                clientName: 'IOS',
                clientVersion: '19.29.1',
                deviceMake: 'Apple',
                deviceModel: 'iPhone16,2',
                hl: 'en',
                gl: 'IN'
            }
        }
    ];

    const errors = [];
    for (const c of clients) {
        try {
            const headers = { ...c.headers };
            if (process.env.YOUTUBE_COOKIE) {
                headers['Cookie'] = process.env.YOUTUBE_COOKIE;
            }
            const resp = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    context: { client: c.client },
                    videoId,
                    contentCheckOk: true,
                    racyOk: true
                })
            });
            const data = await resp.json();
            const status = data?.playabilityStatus?.status;
            const reason = data?.playabilityStatus?.reason || '';
            if (status !== 'OK') {
                errors.push(`${c.name}: ${status} (${reason})`);
                continue;
            }
            const formats = data?.streamingData?.adaptiveFormats || [];
            const audio = formats.find((f) => f.mimeType?.startsWith('audio/mp4') && f.url)
                || formats.find((f) => f.mimeType?.startsWith('audio/') && f.url);
            if (audio && audio.url) {
                return { url: audio.url, client: c.name, errors };
            }
            errors.push(`${c.name}: no direct audio url`);
        } catch (e) {
            errors.push(`${c.name}: ${e.message}`);
        }
    }
    return { url: null, errors };
}

app.get('/search', async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) return res.status(400).send('ERR|Missing query');

    try {
        const lines = await searchYouTube(query);
        if (lines.length === 0) return res.send('NONE');
        res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).send('ERR|Search failed');
    }
});

app.get('/test', async (req, res) => {
    const id = (req.query.id || 'DQgIut9r0JE').trim();
    const start = Date.now();
    try {
        const r = await getYouTubeAudioUrl(id);
        let upstreamStatus = 'not_tested';
        if (r.url) {
            const up = await fetch(r.url, { headers: { Range: 'bytes=0-1023' } });
            upstreamStatus = `${up.status} (${up.headers.get('content-type')})`;
        }
        res.type('text/plain').send(
            `elapsedMs=${Date.now() - start}\nclient=${r.client || 'none'}\nupstream=${upstreamStatus}\nerrors=${JSON.stringify(r.errors)}\nhasUrl=${!!r.url}`
        );
    } catch (err) {
        res.type('text/plain').send(`ERR: ${err.message}`);
    }
});

async function handleStream(rawId, req, res) {
    const id = String(rawId || '').replace(/\.mp3$/i, '').trim();
    if (!/^[a-zA-Z0-9_-]{6,15}$/.test(id)) {
        return res.status(400).send('Invalid YouTube ID');
    }

    const r = await getYouTubeAudioUrl(id);
    if (!r.url) {
        return res.status(502).send(`YouTube blocked: ${r.errors.join('; ')}`);
    }

    const upstream = await fetch(r.url);
    if (!upstream.ok || !upstream.body) {
        return res.status(502).send(`Upstream HTTP ${upstream.status}`);
    }

    res.status(200);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('icy-name', 'STRP YouTube Music');
    res.flushHeaders();

    const ffmpeg = spawn('ffmpeg', [
        '-fflags', '+nobuffer',
        '-flags', 'low_delay',
        '-analyzeduration', '200000',
        '-probesize', '32768',
        '-i', 'pipe:0',
        '-f', 'mp3',
        '-ab', '128k',
        '-vn',
        'pipe:1'
    ]);

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.pipe(ffmpeg.stdin);
    ffmpeg.stdout.pipe(res);
    ffmpeg.stderr.on('data', () => {});

    req.on('close', () => {
        nodeStream.destroy();
        ffmpeg.kill('SIGKILL');
    });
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

app.listen(PORT, '0.0.0.0', () => {
    console.log(`STRP YouTube Music API running on port ${PORT}`);
});

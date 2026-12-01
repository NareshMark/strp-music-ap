const express = require('express');
const fs = require('fs');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;
const COOKIES_PATH = '/tmp/cookies.txt';

const VR_HEADERS = {
    'Content-Type': 'application/json',
    'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3; Build/SQ3A.220605.009.A1; Cronet/132.0.6808.3)'
};

// Write YOUTUBE_COOKIE env var (either Netscape cookies.txt OR "k=v; k2=v2" header) to /tmp/cookies.txt
function prepareCookiesFile() {
    const raw = (process.env.YOUTUBE_COOKIE || '').trim();
    if (!raw) return false;

    if (raw.includes('.youtube.com') && raw.includes('\t')) {
        fs.writeFileSync(COOKIES_PATH, raw + '\n', 'utf8');
        return true;
    }

    const lines = ['# Netscape HTTP Cookie File'];
    const pairs = raw.split(';');
    for (const pair of pairs) {
        const idx = pair.indexOf('=');
        if (idx <= 0) continue;
        const name = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1).trim();
        if (!name) continue;
        lines.push(`.youtube.com\tTRUE\t/\tTRUE\t1893456000\t${name}\t${val}`);
    }

    if (lines.length <= 1) return false;
    fs.writeFileSync(COOKIES_PATH, lines.join('\n') + '\n', 'utf8');
    return true;
}

const hasCookies = prepareCookiesFile();
console.log(`STRP Music API init | hasCookies=${hasCookies}`);

app.get('/', (req, res) => {
    res.send(`STRP Music API (YouTube) is running! Cookies loaded: ${hasCookies}`);
});

// Fast YouTube Search via Innertube WEB API (~200ms)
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
        return `${cleanTitle} (${dur})|${v.videoId}`;
    });
}

async function tryFastVR(videoId) {
    try {
        const resp = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
            method: 'POST',
            headers: VR_HEADERS,
            body: JSON.stringify({
                context: {
                    client: {
                        clientName: 'ANDROID_VR',
                        clientVersion: '1.60.19',
                        androidSdkVersion: 32,
                        hl: 'en',
                        gl: 'IN'
                    }
                },
                videoId,
                contentCheckOk: true,
                racyOk: true
            })
        });
        const data = await resp.json();
        if (data?.playabilityStatus?.status !== 'OK') return null;
        const formats = data?.streamingData?.adaptiveFormats || [];
        const audio = formats.find((f) => f.mimeType?.startsWith('audio/mp4') && f.url)
            || formats.find((f) => f.mimeType?.startsWith('audio/') && f.url);
        return audio ? audio.url : null;
    } catch {
        return null;
    }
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
    const cookieLoaded = prepareCookiesFile();
    const args = ['--no-warnings', '--no-playlist', '--extractor-args', 'youtube:player_client=tv,web', '-g'];
    if (cookieLoaded) args.push('--cookies', COOKIES_PATH);
    args.push(`https://www.youtube.com/watch?v=${id}`);

    const ytdlp = spawn('yt-dlp', args);
    let out = '', err = '';
    ytdlp.stdout.on('data', (d) => { out += d.toString(); });
    ytdlp.stderr.on('data', (d) => { err += d.toString(); });
    ytdlp.on('close', (code) => {
        res.type('text/plain').send(
            `elapsedMs=${Date.now() - start}\ncookieLoaded=${cookieLoaded}\ncode=${code}\nout=${out.slice(0, 120)}\nerr=${err}`
        );
    });
});

async function handleStream(rawId, req, res) {
    const id = String(rawId || '').replace(/\.mp3$/i, '').trim();
    if (!/^[a-zA-Z0-9_-]{6,15}$/.test(id)) {
        return res.status(400).send('Invalid YouTube ID');
    }

    // 1. RapidAPI YouTube MP3 (youtube-mp36) if RAPIDAPI_KEY is set
    const rapidKey = (process.env.RAPIDAPI_KEY || '').trim();
    if (rapidKey) {
        const apiResp = await fetch(`https://youtube-mp36.p.rapidapi.com/dl?id=${encodeURIComponent(id)}`, {
            headers: {
                'x-rapidapi-key': rapidKey,
                'x-rapidapi-host': 'youtube-mp36.p.rapidapi.com'
            }
        });
        const data = await apiResp.json();
        if (data && data.status === 'ok' && data.link) {
            const upstream = await fetch(data.link, {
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
            return res.redirect(302, data.link);
        }
        return res.status(502).send(`RapidAPI error: ${data?.msg || data?.status || 'failed'}`);
    }

    // 2. Try fast ANDROID_VR first (~200ms)
    const vrUrl = await tryFastVR(id);
    if (vrUrl) {
        const upstream = await fetch(vrUrl);
        if (upstream.ok && upstream.body) {
            res.status(200);
            res.setHeader('Content-Type', 'audio/mpeg');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('icy-name', 'STRP YouTube Music');
            res.flushHeaders();

            const ffmpeg = spawn('ffmpeg', [
                '-fflags', '+nobuffer', '-flags', 'low_delay',
                '-analyzeduration', '200000', '-probesize', '32768',
                '-i', 'pipe:0', '-f', 'mp3', '-ab', '128k', '-vn', 'pipe:1'
            ]);
            const nodeStream = Readable.fromWeb(upstream.body);
            nodeStream.pipe(ffmpeg.stdin);
            ffmpeg.stdout.pipe(res);
            ffmpeg.stderr.on('data', () => {});
            req.on('close', () => { nodeStream.destroy(); ffmpeg.kill('SIGKILL'); });
            return;
        }
    }

    // 2. Fallback to yt-dlp with cookies (/tmp/cookies.txt)
    const cookieLoaded = prepareCookiesFile();
    if (!cookieLoaded) {
        return res.status(502).send('YouTube blocked datacenter IP and YOUTUBE_COOKIE is not set.');
    }

    res.status(200);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('icy-name', 'STRP YouTube Music');
    res.flushHeaders();

    const ytdlp = spawn('yt-dlp', [
        '--cookies', COOKIES_PATH,
        '--no-warnings',
        '--no-playlist',
        '--extractor-args', 'youtube:player_client=tv,web',
        '-o', '-',
        `https://www.youtube.com/watch?v=${id}`
    ]);

    const ffmpeg = spawn('ffmpeg', [
        '-fflags', '+nobuffer', '-flags', 'low_delay',
        '-analyzeduration', '200000', '-probesize', '32768',
        '-i', 'pipe:0', '-f', 'mp3', '-ab', '128k', '-vn', 'pipe:1'
    ]);

    ytdlp.stdout.pipe(ffmpeg.stdin);
    ffmpeg.stdout.pipe(res);
    ytdlp.stderr.on('data', (d) => console.error('yt-dlp:', d.toString()));
    ffmpeg.stderr.on('data', () => {});

    req.on('close', () => {
        ytdlp.kill('SIGKILL');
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

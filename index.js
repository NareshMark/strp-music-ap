const express = require('express');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

// In-memory map for SoundCloud track URLs: id -> webpage_url
const scUrlCache = new Map();

function formatDuration(sec) {
    const s = Math.floor(Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' : ''}${r}`;
}

app.get('/', (req, res) => res.send('STRP Music API (SoundCloud) is running!'));

function searchSoundCloud(query) {
    return new Promise((resolve, reject) => {
        const ytdlp = spawn('yt-dlp', [
            '--flat-playlist',
            '--dump-json',
            '--no-warnings',
            `scsearch10:${query}`
        ]);
        let out = '';
        let err = '';
        ytdlp.stdout.on('data', (d) => { out += d.toString(); });
        ytdlp.stderr.on('data', (d) => { err += d.toString(); });
        ytdlp.on('close', (code) => {
            if (code !== 0 && !out.trim()) {
                return reject(new Error(err || 'SoundCloud search failed'));
            }
            const lines = out
                .trim()
                .split('\n')
                .map((line) => {
                    try {
                        const v = JSON.parse(line);
                        const id = `sc_${v.id}`;
                        if (v.url || v.webpage_url) {
                            scUrlCache.set(id, v.webpage_url || v.url);
                        }
                        const title = (v.title || 'Unknown')
                            .replace(/[|\r\n~]/g, ' ')
                            .slice(0, 64);
                        const dur = v.duration_string || formatDuration(v.duration);
                        return `${title} (${dur})|${id}`;
                    } catch {
                        return null;
                    }
                })
                .filter(Boolean);
            resolve(lines);
        });
    });
}

function getDirectMp3Url(trackUrl) {
    return new Promise((resolve) => {
        const ytdlp = spawn('yt-dlp', [
            '--no-warnings',
            '-f', 'http_mp3_1_0/http_mp3_128/best[ext=mp3]',
            '-g',
            trackUrl
        ]);
        let out = '';
        ytdlp.stdout.on('data', (d) => { out += d.toString(); });
        ytdlp.on('close', (code) => {
            const url = out.trim().split('\n')[0];
            resolve(code === 0 && url && url.startsWith('http') ? url : null);
        });
    });
}

app.get('/search', async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) {
        return res.status(400).send('ERR|Missing query');
    }

    try {
        const lines = await searchSoundCloud(query);
        if (lines.length === 0) {
            return res.send('NONE');
        }
        res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).send('ERR|Search failed');
    }
});

app.get('/test', async (req, res) => {
    try {
        const lines = await searchSoundCloud('anirudh');
        const firstId = lines[0].split('|')[1];
        const trackUrl = scUrlCache.get(firstId);
        const directMp3 = await getDirectMp3Url(trackUrl);
        res.type('text/plain').send(`trackUrl=${trackUrl}\ndirectMp3=${directMp3}`);
    } catch (err) {
        res.type('text/plain').send(`ERR: ${err.message}`);
    }
});

async function handleStream(id, req, res) {
    const trackUrl = scUrlCache.get(id);
    if (!trackUrl) {
        return res.status(404).send('Track expired, please search again');
    }

    // Try progressive MP3 first (instant start + Content-Length, works on PC SA-MP BASS)
    const directMp3 = await getDirectMp3Url(trackUrl);
    if (directMp3) {
        const upstream = await fetch(directMp3, {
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

    // Fallback: transcode HLS/m3u8 to MP3 with Shoutcast-compatible headers
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('icy-name', 'STRP Music');

    const ytdlp = spawn('yt-dlp', ['-f', 'bestaudio', '-o', '-', trackUrl]);
    const ffmpeg = spawn('ffmpeg', ['-i', 'pipe:0', '-f', 'mp3', '-ab', '128k', '-vn', 'pipe:1']);

    ytdlp.stdout.pipe(ffmpeg.stdin);
    ffmpeg.stdout.pipe(res);
    ytdlp.stderr.on('data', () => {});
    ffmpeg.stderr.on('data', () => {});

    req.on('close', () => {
        ytdlp.kill('SIGKILL');
        ffmpeg.kill('SIGKILL');
    });
}

app.get('/stream', (req, res) => {
    const id = (req.query.id || '').trim();
    handleStream(id, req, res).catch((err) => {
        console.error('Stream error:', err.message);
        if (!res.headersSent) res.status(500).send('Stream error');
    });
});

app.get('/play/:id.mp3', (req, res) => {
    const id = (req.params.id || '').trim();
    handleStream(id, req, res).catch((err) => {
        console.error('Play error:', err.message);
        if (!res.headersSent) res.status(500).send('Stream error');
    });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`STRP Music API running on port ${PORT}`);
});

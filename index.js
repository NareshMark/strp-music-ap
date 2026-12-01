const express = require('express');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

// In-memory map for SoundCloud track URLs: id -> webpage_url
const scUrlCache = new Map();

const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9'
};

function formatDuration(sec) {
    const s = Math.floor(Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function decodeHtml(str) {
    return (str || '')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#039;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
}

app.get('/', (req, res) => res.send('STRP Music API is running!'));

async function searchJioSaavn(query) {
    const url = `https://www.jiosaavn.com/api.php?__call=search.getResults&p=1&n=10&q=${encodeURIComponent(query)}&_format=json&_marker=0&ctx=web6dot0`;
    const resp = await fetch(url, { headers: BROWSER_HEADERS });
    const text = await resp.text();
    if (!text.trim().startsWith('{')) {
        throw new Error('JioSaavn blocked/returned HTML');
    }
    const data = JSON.parse(text);
    const results = data.results || [];
    return results.slice(0, 10).map((s) => {
        const title = decodeHtml(s.song || s.title || 'Unknown')
            .replace(/[|\r\n~]/g, ' ')
            .slice(0, 64);
        return `${title} (${formatDuration(s.duration)})|${s.id}`;
    });
}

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

// Search songs (JioSaavn first, automatic SoundCloud fallback)
app.get('/search', async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) {
        return res.status(400).send('ERR|Missing query');
    }

    try {
        let lines = [];
        try {
            lines = await searchJioSaavn(query);
        } catch (e) {
            console.log('JioSaavn fallback to SoundCloud:', e.message);
            lines = await searchSoundCloud(query);
        }

        if (lines.length === 0) {
            return res.send('NONE');
        }
        res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).send('ERR|Search failed');
    }
});

async function getJioSaavnStreamUrl(id) {
    const detailsUrl = `https://www.jiosaavn.com/api.php?__call=song.getDetails&cc=in&_marker=0&_format=json&pids=${encodeURIComponent(id)}`;
    const detailsResp = await fetch(detailsUrl, { headers: BROWSER_HEADERS });
    const text = await detailsResp.text();
    if (!text.trim().startsWith('{')) return null;
    const details = JSON.parse(text);
    const song = details[id];
    if (!song || !song.encrypted_media_url) return null;

    const authApi = `https://www.jiosaavn.com/api.php?__call=song.generateAuthToken&url=${encodeURIComponent(song.encrypted_media_url)}&bitrate=128&api_version=4&_format=json&ctx=web6dot0&_marker=0`;
    const authResp = await fetch(authApi, { headers: BROWSER_HEADERS });
    const authText = await authResp.text();
    if (!authText.trim().startsWith('{')) return null;
    const authData = JSON.parse(authText);
    return authData.auth_url || null;
}

app.get('/test', async (req, res) => {
    const id = (req.query.id || 'qbQ0IFxj').trim();
    try {
        const audioUrl = await getJioSaavnStreamUrl(id);
        if (!audioUrl) return res.type('text/plain').send('No audioUrl');
        const r = await fetch(audioUrl, { headers: BROWSER_HEADERS });
        res.type('text/plain').send(`audioUrl=${audioUrl}\nstatus=${r.status}\ncontent-type=${r.headers.get('content-type')}\nlen=${r.headers.get('content-length')}`);
    } catch (err) {
        res.type('text/plain').send(`ERR: ${err.message}`);
    }
});

// Stream audio as MP3 using ffmpeg so SA-MP BASS engine plays any song reliably.
app.get('/stream', async (req, res) => {
    const id = (req.query.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{3,24}$/.test(id)) {
        return res.status(400).send('Invalid song ID');
    }

    try {
        if (id.startsWith('sc_')) {
            const trackUrl = scUrlCache.get(id);
            if (!trackUrl) {
                return res.status(404).send('Track expired, please search again');
            }

            res.setHeader('Content-Type', 'audio/mpeg');
            res.setHeader('Transfer-Encoding', 'chunked');

            const ytdlp = spawn('yt-dlp', ['-f', 'bestaudio', '-o', '-', trackUrl]);
            const ffmpeg = spawn('ffmpeg', ['-i', 'pipe:0', '-f', 'mp3', '-ab', '128k', '-vn', 'pipe:1']);

            ytdlp.stdout.pipe(ffmpeg.stdin);
            ffmpeg.stdout.pipe(res);
            ytdlp.stderr.on('data', (d) => console.error('yt-dlp:', d.toString()));
            ffmpeg.stderr.on('data', (d) => console.error('ffmpeg:', d.toString()));

            req.on('close', () => {
                ytdlp.kill('SIGKILL');
                ffmpeg.kill('SIGKILL');
            });
            return;
        }

        const audioUrl = await getJioSaavnStreamUrl(id);
        if (!audioUrl) {
            return res.status(404).send('Song not found');
        }

        const audioResp = await fetch(audioUrl, { headers: BROWSER_HEADERS });
        if (!audioResp.ok || !audioResp.body) {
            return res.status(502).send('Upstream audio fetch failed');
        }

        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Transfer-Encoding', 'chunked');

        const ffmpeg = spawn('ffmpeg', ['-i', 'pipe:0', '-f', 'mp3', '-ab', '128k', '-vn', 'pipe:1']);
        Readable.fromWeb(audioResp.body).pipe(ffmpeg.stdin);
        ffmpeg.stdout.pipe(res);
        ffmpeg.stderr.on('data', (d) => console.error('ffmpeg:', d.toString()));

        req.on('close', () => {
            ffmpeg.kill('SIGKILL');
        });
    } catch (err) {
        console.error('Stream error:', err.message);
        if (!res.headersSent) {
            res.status(500).send('Stream error');
        }
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`STRP Music API running on port ${PORT}`);
});

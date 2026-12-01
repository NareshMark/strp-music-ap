const express = require('express');
const { spawn } = require('child_process');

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

// Search songs via SoundCloud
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
        const ytdlp = spawn('yt-dlp', ['-g', '-f', 'bestaudio', trackUrl]);
        let out = '', err = '';
        ytdlp.stdout.on('data', (d) => { out += d.toString(); });
        ytdlp.stderr.on('data', (d) => { err += d.toString(); });
        ytdlp.on('close', (code) => {
            res.type('text/plain').send(`trackUrl=${trackUrl}\ncode=${code}\nout=${out}\nerr=${err}`);
        });
    } catch (err) {
        res.type('text/plain').send(`ERR: ${err.message}`);
    }
});

// Stream audio as MP3 using yt-dlp + ffmpeg so SA-MP BASS engine plays any song reliably.
app.get('/stream', (req, res) => {
    const id = (req.query.id || '').trim();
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
    ffmpeg.stderr.on('data', () => {});

    req.on('close', () => {
        ytdlp.kill('SIGKILL');
        ffmpeg.kill('SIGKILL');
    });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`STRP Music API running on port ${PORT}`);
});

const express = require('express');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => res.send('STRP Music API is running!'));

// Search YouTube using yt-dlp (more reliable than scraping libraries)
app.get('/search', (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) {
        return res.status(400).send('ERR|Missing query');
    }

    const ytdlp = spawn('yt-dlp', [
        '--flat-playlist',
        '--dump-json',
        '--no-warnings',
        `ytsearch10:${query}`
    ]);

    let out = '';
    let errOut = '';

    ytdlp.stdout.on('data', (chunk) => { out += chunk.toString(); });
    ytdlp.stderr.on('data', (chunk) => { errOut += chunk.toString(); });

    ytdlp.on('close', (code) => {
        if (code !== 0 && !out.trim()) {
            console.error('yt-dlp search error:', errOut);
            return res.status(500).send('ERR|Search failed');
        }

        const lines = out
            .trim()
            .split('\n')
            .map((line) => {
                try {
                    const v = JSON.parse(line);
                    const cleanTitle = (v.title || 'Unknown')
                        .replace(/[|\r\n~]/g, ' ')
                        .slice(0, 64);
                    const dur = v.duration_string || '0:00';
                    return `${cleanTitle} (${dur})|${v.id}`;
                } catch {
                    return null;
                }
            })
            .filter(Boolean);

        if (lines.length === 0) {
            return res.send('NONE');
        }
        res.type('text/plain').send(lines.join('\n'));
    });
});

// Debug endpoint to see yt-dlp stderr on Render
app.get('/test', (req, res) => {
    const id = (req.query.id || 'UDOIFBU543k').trim();
    const ytdlp = spawn('yt-dlp', [
        '--extractor-args', 'youtube:player_client=tv,ios,mweb',
        '-g', '-f', 'bestaudio',
        `https://www.youtube.com/watch?v=${id}`
    ]);
    let out = '', err = '';
    ytdlp.stdout.on('data', (d) => { out += d.toString(); });
    ytdlp.stderr.on('data', (d) => { err += d.toString(); });
    ytdlp.on('close', (code) => {
        res.type('text/plain').send(`code=${code}\nstdout=${out}\nstderr=${err}`);
    });
});

// Stream audio as MP3 using yt-dlp + ffmpeg so SA-MP BASS engine plays any song reliably.
app.get('/stream', (req, res) => {
    const id = (req.query.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,15}$/.test(id)) {
        return res.status(400).send('Invalid video ID');
    }

    const url = `https://www.youtube.com/watch?v=${id}`;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Transfer-Encoding', 'chunked');

    const ytdlp = spawn('yt-dlp', [
        '--extractor-args', 'youtube:player_client=tv,ios,mweb',
        '-f', 'bestaudio',
        '--no-playlist',
        '-o', '-',
        url
    ]);

    const ffmpeg = spawn('ffmpeg', [
        '-i', 'pipe:0',
        '-f', 'mp3',
        '-ab', '128k',
        '-vn',
        'pipe:1'
    ]);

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

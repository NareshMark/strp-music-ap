const express = require('express');
const { spawn } = require('child_process');
const YouTube = require('youtube-sr').default;

const app = express();
const PORT = process.env.PORT || 3000;

// Search YouTube and return plain text lines: "Title (Duration)|VideoID"
// Easy for SA-MP Pawn HTTP() to parse without a JSON library.
app.get('/search', async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) {
        return res.status(400).send('ERR|Missing query');
    }

    try {
        const results = await YouTube.search(query, { limit: 10, type: 'video' });
        if (!results || results.length === 0) {
            return res.send('NONE');
        }

        const lines = results.map((v) => {
            // Strip characters that break SA-MP dialogs or our '|' delimiter
            const cleanTitle = (v.title || 'Unknown')
                .replace(/[|\r\n~]/g, ' ')
                .slice(0, 64);
            const dur = v.durationFormatted || '0:00';
            return `${cleanTitle} (${dur})|${v.id}`;
        });

        res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).send('ERR|Search failed');
    }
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

    ytdlp.stderr.on('data', () => {});
    ffmpeg.stderr.on('data', () => {});

    req.on('close', () => {
        ytdlp.kill('SIGKILL');
        ffmpeg.kill('SIGKILL');
    });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`STRP Music API running on port ${PORT}`);
});

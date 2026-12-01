const express = require('express');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

function formatDuration(sec) {
    const s = parseInt(sec, 10) || 0;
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

app.get('/', (req, res) => res.send('STRP Music API (JioSaavn) is running!'));

// Search songs via JioSaavn (Tamil, Hindi, English, etc.)
app.get('/search', async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query) {
        return res.status(400).send('ERR|Missing query');
    }

    try {
        const url = `https://www.jiosaavn.com/api.php?__call=search.getResults&p=1&n=10&q=${encodeURIComponent(query)}&_format=json&_marker=0&ctx=web6dot0`;
        const resp = await fetch(url);
        const data = await resp.json();
        const results = data.results || [];

        if (results.length === 0) {
            return res.send('NONE');
        }

        const lines = results.slice(0, 10).map((s) => {
            const title = decodeHtml(s.song || s.title || 'Unknown')
                .replace(/[|\r\n~]/g, ' ')
                .slice(0, 64);
            const dur = formatDuration(s.duration);
            return `${title} (${dur})|${s.id}`;
        });

        res.type('text/plain').send(lines.join('\n'));
    } catch (err) {
        console.error('Search error:', err.message);
        res.status(500).send('ERR|Search failed');
    }
});

async function getJioSaavnStreamUrl(id) {
    const detailsUrl = `https://www.jiosaavn.com/api.php?__call=song.getDetails&cc=in&_marker=0&_format=json&pids=${encodeURIComponent(id)}`;
    const detailsResp = await fetch(detailsUrl);
    const details = await detailsResp.json();
    const song = details[id];
    if (!song || !song.encrypted_media_url) {
        return null;
    }

    const authApi = `https://www.jiosaavn.com/api.php?__call=song.generateAuthToken&url=${encodeURIComponent(song.encrypted_media_url)}&bitrate=128&api_version=4&_format=json&ctx=web6dot0&_marker=0`;
    const authResp = await fetch(authApi);
    const authData = await authResp.json();
    return authData.auth_url || null;
}

app.get('/test', async (req, res) => {
    const id = (req.query.id || 'qbQ0IFxj').trim();
    try {
        const streamUrl = await getJioSaavnStreamUrl(id);
        res.type('text/plain').send(streamUrl ? `OK: ${streamUrl}` : 'ERR: No stream URL');
    } catch (err) {
        res.type('text/plain').send(`ERR: ${err.message}`);
    }
});

// Stream audio as MP3 using ffmpeg so SA-MP BASS engine plays any song reliably.
app.get('/stream', async (req, res) => {
    const id = (req.query.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{4,20}$/.test(id)) {
        return res.status(400).send('Invalid song ID');
    }

    try {
        const audioUrl = await getJioSaavnStreamUrl(id);
        if (!audioUrl) {
            return res.status(404).send('Song not found');
        }

        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Transfer-Encoding', 'chunked');

        const ffmpeg = spawn('ffmpeg', [
            '-i', audioUrl,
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

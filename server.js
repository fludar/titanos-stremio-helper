import fs from 'fs';
import os from 'os';
import path from 'path';
import WebTorrent from 'webtorrent';
import express from 'express';
import cors from 'cors';
import rangeParser from 'range-parser';
import pump from 'pump';

const app = express();
app.use(cors());

const CACHE_DIR = path.join(os.tmpdir(), 'titanos-stremio-cache');

function resetCacheDir() {
    try {
        fs.rmSync(CACHE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        fs.mkdirSync(CACHE_DIR, { recursive: true });
    } catch (err) {
        console.error('Cache dir cleanup warning:', err.message);
    }
}

// Wipe any stale leftovers from a previous crash on startup
resetCacheDir();

const client = new WebTorrent({
    dht: true,
    maxConns: 100,
    downloadLimit: -1,
    uploadLimit: -1
});
client.on('error', (e) => console.error('WebTorrent error:', e));

const activeStreams = new Map();
let latestInfoHash = null;

function cleanupIdleTorrents(keepInfoHash) {
    for (const torrent of client.torrents) {
        if (torrent.infoHash === keepInfoHash) continue;
        if ((activeStreams.get(torrent.infoHash) || 0) > 0) continue;

        console.log(`Cleaning up idle torrent: ${torrent.name || torrent.infoHash}`);
        torrent.destroy({ destroyStore: true }, (err) => {
            if (err) console.error('Error destroying idle torrent:', err);
        });
    }
}

function trackStream(infoHash, res) {
    activeStreams.set(infoHash, (activeStreams.get(infoHash) || 0) + 1);
    let cleaned = false;

    const decrement = () => {
        if (cleaned) return;
        cleaned = true;
        const remaining = (activeStreams.get(infoHash) || 1) - 1;
        if (remaining <= 0) {
            activeStreams.delete(infoHash);
            if (infoHash !== latestInfoHash) {
                cleanupIdleTorrents(latestInfoHash);
            }
        } else {
            activeStreams.set(infoHash, remaining);
        }
    };

    res.once('close', decrement);
    res.once('finish', decrement);
}

app.get('/stream', (req, res) => {
    const magnetURI = req.query.torrent;

    if (!magnetURI || !magnetURI.startsWith('magnet:')) {
        return res.status(400).send('Missing or invalid magnet URI');
    }

    const infoHashMatch = magnetURI.match(/btih:([a-f0-9]{40}|[A-Z2-7]{32})/i);
    if (!infoHashMatch) {
        return res.status(400).send('Invalid magnet URI');
    }

    const rawIdx = req.query.fileIdx;
    const parsedIdx = rawIdx !== undefined ? Number(rawIdx) : null;
    const fileIdx = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : null;

    const infoHash = infoHashMatch[1].toLowerCase();
    latestInfoHash = infoHash;
    cleanupIdleTorrents(latestInfoHash);

    const existingTorrent = client.torrents.find(t => t.infoHash === infoHash);

    if (existingTorrent && existingTorrent.ready) {
        console.log(`Torrent exists, streaming (fileIdx=${fileIdx ?? 'auto'})`);
        return handleReadyTorrent(existingTorrent, req, res, fileIdx);
    }

    if (existingTorrent && !existingTorrent.ready) {
        console.log('Torrent exists, waiting for metadata...');
        const onReady = () => handleReadyTorrent(existingTorrent, req, res, fileIdx);
        existingTorrent.once('ready', onReady);
        req.once('close', () => existingTorrent.removeListener('ready', onReady));
        return;
    }

    console.log(`Adding torrent (fileIdx=${fileIdx ?? 'auto'})...`);

    client.add(magnetURI, { path: CACHE_DIR }, (torrent) => {
        torrent.on('error', (err) => {
            console.error('Torrent error:', err);
            if (!res.headersSent) {
                res.status(500).send('Torrent error: ' + err.message);
            }
        });

        handleReadyTorrent(torrent, req, res, fileIdx);
    });
});

function handleReadyTorrent(torrent, req, res, fileIdx = null) {
    if (req.destroyed || res.writableEnded || res.headersSent) {
        return;
    }

    const videoFile = selectVideoFile(torrent, fileIdx);
    if (!videoFile) {
        console.error('No video file found');
        return res.status(404).send('No video file found');
    }

    const selectedIdx = torrent.files.indexOf(videoFile);

    if (torrent._activeFileIdx !== selectedIdx) {
        console.log(`Selected [${selectedIdx}]: ${videoFile.name} (${(videoFile.length / 1024 / 1024).toFixed(2)} MB)`);

        torrent.files.forEach(f => f.deselect());
        videoFile.select();
        torrent._activeFileIdx = selectedIdx;

        const pieceLength = torrent.pieceLength;
        const startPiece = Math.floor(videoFile.offset / pieceLength);
        const lastFilePiece = Math.floor((videoFile.offset + videoFile.length - 1) / pieceLength);

        const headCount = Math.max(1, Math.min(4, Math.ceil((8 * 1024 * 1024) / pieceLength)));
        const endPiece = Math.min(lastFilePiece, startPiece + headCount - 1);

        if (startPiece <= endPiece && endPiece < torrent.pieces.length) {
            torrent.critical(startPiece, endPiece);
        }

        const tailCount = pieceLength < 2 * 1024 * 1024 ? 2 : 1;
        const tailStartPiece = Math.max(startPiece, lastFilePiece - tailCount + 1);
        if (tailStartPiece <= lastFilePiece && lastFilePiece < torrent.pieces.length) {
            torrent.critical(tailStartPiece, lastFilePiece);
        }

        console.log(`Prioritized pieces ${startPiece}-${endPiece} & ${tailStartPiece}-${lastFilePiece} | Peers: ${torrent.numPeers}`);
    }

    streamFile(torrent, videoFile, req, res);
}

function selectVideoFile(torrent, fileIdx = null) {
    if (Number.isInteger(fileIdx) && fileIdx >= 0 && fileIdx < torrent.files.length) {
        return torrent.files[fileIdx];
    }

    const videoExts = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.flv', '.wmv', '.ts', '.m2ts'];
    const videoFiles = torrent.files.filter(f =>
        videoExts.some(ext => f.name.toLowerCase().endsWith(ext))
    );

    if (videoFiles.length > 0) {
        return videoFiles.reduce((a, b) => a.length > b.length ? a : b);
    }

    return torrent.files.reduce((a, b) => a.length > b.length ? a : b);
}

function getMimeType(filename) {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.mkv')) return 'video/x-matroska';
    if (lower.endsWith('.webm')) return 'video/webm';
    if (lower.endsWith('.avi')) return 'video/x-msvideo';
    if (lower.endsWith('.mov')) return 'video/quicktime';
    if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) return 'video/mp2t';
    return 'video/mp4';
}

function streamFile(torrent, file, req, res) {
    if (res.headersSent) return;

    const contentType = getMimeType(file.name);

    if (req.method === 'HEAD') {
        res.writeHead(200, {
            'Content-Length': file.length,
            'Accept-Ranges': 'bytes',
            'Content-Type': contentType
        });
        return res.end();
    }

    const range = req.headers.range;
    trackStream(torrent.infoHash, res);

    if (range) {
        const ranges = rangeParser(file.length, range);

        if (ranges === -1 || ranges === -2 || !ranges.length) {
            return res.status(416).send('Range Not Satisfiable');
        }

        const { start, end } = ranges[0];
        console.log(`Streaming ${file.name} [${start}-${end}]`);

        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${file.length}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType
        });

        pump(file.createReadStream({ start, end }), res, (err) => {
            if (err && err.message !== 'premature close') {
                console.error('Stream error:', err.message);
            }
        });
    } else {
        console.log(`Streaming ${file.name} [full]`);

        res.writeHead(200, {
            'Content-Length': file.length,
            'Accept-Ranges': 'bytes',
            'Content-Type': contentType
        });

        pump(file.createReadStream(), res, (err) => {
            if (err && err.message !== 'premature close') {
                console.error('Stream error:', err.message);
            }
        });
    }
}

app.get('/status', (req, res) => {
    const magnetURI = req.query.torrent;
    if (!magnetURI) {
        return res.status(400).send('Missing torrent parameter');
    }

    const infoHashMatch = magnetURI.match(/btih:([a-f0-9]{40}|[A-Z2-7]{32})/i);
    if (!infoHashMatch) {
        return res.status(400).send('Invalid magnet URI');
    }

    const infoHash = infoHashMatch[1].toLowerCase();
    const torrent = client.torrents.find(t => t.infoHash === infoHash);

    if (!torrent) {
        return res.json({ exists: false });
    }

    res.json({
        exists: true,
        infoHash: torrent.infoHash,
        name: torrent.name,
        ready: torrent.ready,
        activeStreams: activeStreams.get(torrent.infoHash) || 0,
        progress: (torrent.progress * 100).toFixed(2) + '%',
        downloadSpeed: (torrent.downloadSpeed / 1024 / 1024).toFixed(2) + ' MB/s',
        uploadSpeed: (torrent.uploadSpeed / 1024 / 1024).toFixed(2) + ' MB/s',
        downloaded: (torrent.downloaded / 1024 / 1024).toFixed(2) + ' MB',
        peers: torrent.numPeers,
        files: torrent.files.map((f, i) => ({
            idx: i,
            name: f.name,
            size: (f.length / 1024 / 1024).toFixed(2) + ' MB'
        }))
    });
});

app.get('/torrents', (req, res) => {
    res.json(client.torrents.map(t => ({
        infoHash: t.infoHash,
        name: t.name,
        selectedFile: t._activeFileIdx != null ? t.files[t._activeFileIdx]?.name : null,
        ready: t.ready,
        activeStreams: activeStreams.get(t.infoHash) || 0,
        progress: (t.progress * 100).toFixed(2) + '%',
        downloaded: (t.downloaded / 1024 / 1024).toFixed(2) + ' MB',
        peers: t.numPeers,
        downloadSpeed: (t.downloadSpeed / 1024 / 1024).toFixed(2) + ' MB/s'
    })));
});

export async function shutdownStreamServer() {
    console.log('\nShutting down stream server and cleaning cache...');
    await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        client.destroy(() => {
            clearTimeout(timer);
            resolve();
        });
    });

    try {
        fs.rmSync(CACHE_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        console.log('Cache cleaned successfully.');
    } catch (err) {
        console.error('Failed to remove cache dir:', err.message);
    }
}

export default app;
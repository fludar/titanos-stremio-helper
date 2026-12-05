import sdk from 'stremio-addon-sdk';
const { addonBuilder } = sdk;
import { getLocalIp } from './network.js';

const manifest = {
    id: 'org.titanos.helper',
    version: '1.0.0',
    name: 'TitanOS Helper',
    description: 'Stream torrentio torrents to your philips tv using your computer as a bridge.',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [],
    behaviorHints: {
        configurable: false
    }
};

const builder = new addonBuilder(manifest);

const TORRENTIO_BASE = 'https://torrentio.strem.fun';
const STREAM_PORT = 7001;

builder.defineStreamHandler(async ({ type, id }) => {
    console.log(`[addon.js] Stream request for ${type} ${id}`);
    const url = `${TORRENTIO_BASE}/stream/${type}/${id}.json`;

    try {
        const response = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept': 'application/json'
            }
        });

        if (!response.ok) {
            console.error('[addon.js] Torrentio HTTP error:', response.status);
            return { streams: [] };
        }

        const data = await response.json();

        if (!data.streams || data.streams.length === 0) {
            console.log('[addon.js] No streams found from Torrentio.');
            return { streams: [] };
        }

        const localIp = getLocalIp();

        const defaultTrackers = [
            'udp://tracker.opentrackr.org:1337/announce',
            'udp://open.stealth.si:80/announce',
            'udp://tracker.torrent.eu.org:451/announce',
            'udp://explodie.org:6969/announce',
            'udp://tracker.openbittorrent.com:6969/announce'
        ];

        const streams = data.streams.map(stream => {
            const hash = stream.infoHash || stream.infohash || stream.hash || stream.btih;
            if (!hash) return null;

            const baseMagnet = `magnet:?xt=urn:btih:${hash}`;
            const sourceTrackers = Array.isArray(stream.sources)
                ? stream.sources
                    .filter(s => typeof s === 'string' && s.startsWith('tracker:'))
                    .map(s => s.slice('tracker:'.length))
                : [];

            const trackersList = [...new Set([...sourceTrackers, ...defaultTrackers])].slice(0, 10);
            const magnetWithTrackers = trackersList.reduce(
                (m, tr) => m + `&tr=${encodeURIComponent(tr)}`,
                baseMagnet
            );

            let localUrl = `http://${localIp}:${STREAM_PORT}/stream?torrent=${encodeURIComponent(magnetWithTrackers)}`;
            if (stream.fileIdx !== undefined && stream.fileIdx !== null) {
                localUrl += `&fileIdx=${encodeURIComponent(stream.fileIdx)}`;
            }

            return {
                name: `[Local] ${stream.name}`,
                title: stream.title,
                url: localUrl
            };
        }).filter(Boolean);

        console.log(`[addon.js] Built ${streams.length} local stream(s)`);
        return { streams };
    } catch (error) {
        console.error('[addon.js] Error fetching streams from Torrentio:', error);
        return { streams: [] };
    }
});

export const addon = builder.getInterface();
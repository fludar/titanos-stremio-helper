import sdk from 'stremio-addon-sdk';
import express from 'express';
import { addon } from './addon.js';
import serverApp, { shutdownStreamServer } from './server.js';
import { getLocalIp } from './network.js';

const addonApp = express();
const ADDON_PORT = 7000;
const STREAM_PORT = 7001;

addonApp.get('/', (req, res) => {
    res.redirect('/manifest.json');
});

addonApp.use('/', sdk.getRouter(addon));

const addonHttpServer = addonApp.listen(ADDON_PORT, '0.0.0.0', () => {
    console.log(`Addon server is running on http://${getLocalIp()}:${ADDON_PORT}/manifest.json`);
});

const streamHttpServer = serverApp.listen(STREAM_PORT, '0.0.0.0', () => {
    console.log(`Stream server is running on http://${getLocalIp()}:${STREAM_PORT}`);
});

// Prevent Node from killing long-running or paused TV video connections
streamHttpServer.timeout = 0;
streamHttpServer.requestTimeout = 0;

let shuttingDown = false;
async function handleShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;

    addonHttpServer.close();
    addonHttpServer.closeAllConnections?.();
    streamHttpServer.close();
    streamHttpServer.closeAllConnections?.();

    await shutdownStreamServer();
    process.exit(0);
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
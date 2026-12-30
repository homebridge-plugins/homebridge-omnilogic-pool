const path = require('node:path');

// Say this before loading anything. If loading fails, the page still opens and
// can say what to do, instead of showing a spinner forever.
process.send?.({ action: 'ready', payload: { server: true } });

const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { PoolFinder } = require('../dist/find-pool');
const { checkController } = require('../dist/check-controller');
const { savedReport } = require('../dist/support-report');

const server = new HomebridgePluginUiServer();
const folder = path.join(server.homebridgeStoragePath, 'persist');
const finder = new PoolFinder(folder);
server.onRequest('/find', (request) => finder.find(request));
server.onRequest('/check', (request) => checkController(request));
server.onRequest('/report', () => savedReport(folder));

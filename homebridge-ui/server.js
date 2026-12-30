const path = require('node:path');

// Say this before loading anything. If loading fails, the page still opens and
// can say what to do, instead of showing a spinner forever.
process.send?.({ action: 'ready', payload: { server: true } });

const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { PoolFinder } = require('../dist/find-pool');
const { checkController } = require('../dist/check-controller');

const server = new HomebridgePluginUiServer();
const finder = new PoolFinder(path.join(server.homebridgeStoragePath, 'persist'));
server.onRequest('/find', (request) => finder.find(request));
server.onRequest('/check', (request) => checkController(request));

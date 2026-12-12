'use strict';
const path = require('node:path');
const { atomicJson } = require('../automation/core.cjs');
const { readAppPreferences: read } = require('../shared');
const file = root => path.join(root, '.private', 'app-settings.json');
function save(root, request) {
  const settings = { ...read(root), closeToTray: request.closeToTray };
  if (request.returnsByOrderDate !== undefined) settings.returnsByOrderDate = request.returnsByOrderDate;
  atomicJson(file(root), settings); return settings;
}
module.exports = { read, save };

'use strict';

const test = require('node:test');
require('./support/notice-packages.cjs');
const assets = require('./support/notice-assets.cjs');
require('./support/notice-rust.cjs');
assets.registerMissingAssets(test);

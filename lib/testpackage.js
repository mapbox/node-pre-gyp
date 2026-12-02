'use strict';

module.exports = exports = testpackage;

exports.usage = 'Tests that the staged package is valid';

const fs = require('fs');
const log = require('./util/log.js');
const versioning = require('./util/versioning.js');
const napi = require('./util/napi.js');
const testbinary = require('./testbinary.js');
const tar = require('tar');

async function testpackageAsync(gyp, argv) {
  const package_json = gyp.package_json;
  const napi_build_version = napi.get_napi_build_version_from_command_args(argv);
  const opts = versioning.evaluate(package_json, gyp.opts, napi_build_version);
  const tarball = opts.staged_tarball;

  try {
    await fs.promises.access(tarball);
  } catch {
    throw new Error('Cannot test package because ' + tarball + ' missing: run `node-pre-gyp package` first');
  }

  const to = opts.module_path;
  await fs.promises.mkdir(to, { recursive: true });

  function log_entry(entry) {
    log.info('install', 'unpacking [' + entry.path + ']');
  }

  await tar.extract({
    file: tarball,
    cwd: to,
    strip: 1,
    onEntry: log_entry
  });
}

function testpackage(gyp, argv, callback) {
  const package_json = gyp.package_json;

  function after_extract() {
    testbinary(gyp, argv, (err) => {
      if (err) {
        return callback(err);
      } else {
        console.log('[' + package_json.name + '] Package appears valid');
        return callback();
      }
    });
  }

  testpackageAsync(gyp, argv).then( after_extract, callback );
}

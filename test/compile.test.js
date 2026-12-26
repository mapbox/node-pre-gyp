'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('tape');
const compile = require('../lib/util/compile.js');

const win = process.platform === 'win32';

function temp_dir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npg cmd '));
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('which_node_gyp finds the npm that comes with node', (t) => {
  const dir = temp_dir(t);
  const { execPath, env: { npm_config_node_gyp } } = process;
  t.teardown(() => {
    process.execPath = execPath;
    if (npm_config_node_gyp !== undefined) process.env.npm_config_node_gyp = npm_config_node_gyp;
  });
  delete process.env.npm_config_node_gyp;
  process.execPath = path.join(dir, 'bin/node');

  if (compile.which_node_gyp()) {
    t.skip('a node-gyp in node_modules is found first');
    return t.end();
  }
  for (const node_modules of win ? ['lib/node_modules', 'bin/node_modules'] : ['lib/node_modules']) {
    const node_gyp = path.join(dir, node_modules, 'npm/node_modules/node-gyp/bin/node-gyp.js');
    fs.mkdirSync(path.dirname(node_gyp), { recursive: true });
    fs.writeFileSync(node_gyp, '');
    t.equal(compile.which_node_gyp(), node_gyp);
    fs.rmSync(node_gyp);
  }
  t.end();
});

// https://github.com/mapbox/node-pre-gyp/issues/715
test('run_gyp starts a .cmd file and keeps its arguments', { skip: !win && 'Windows only' }, (t) => {
  const dir = temp_dir(t);
  const { PATH } = process.env;
  t.teardown(() => { process.env.PATH = PATH; });
  process.env.PATH = dir + path.delimiter + PATH;

  const out = path.join(dir, 'args.json');
  fs.writeFileSync(path.join(dir, 'args.js'), `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
  // nw-gyp is always started as a .cmd file, npm creates such a file for each command of a package
  fs.writeFileSync(path.join(dir, 'nw-gyp.cmd'), `@"${process.execPath}" "%~dp0args.js" %*\r\n`);

  const args = ['configure', '--module=C:\\a b\\x.node', '--module_name=x&y'];
  compile.run_gyp(args, { runtime: 'node-webkit' }, (err) => {
    t.error(err);
    t.deepEqual(fs.existsSync(out) && JSON.parse(fs.readFileSync(out, 'utf8')), args);
    t.end();
  });
});

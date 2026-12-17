'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const test = require('tape');
const nock = require('nock');
const tar = require('tar');
const install = require('../lib/install.js');

test('should follow redirects', (t) => {
  // always use mock host for this test
  const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';

  // dummy tar.gz data, contains a blank directory.
  const targz = 'H4sICPr8u1oCA3kudGFyANPTZ6A5MDAwMDc1VQDTZhAaCGA0hGNobGRqZm5uZmxupGBgaGhiZsKgYMpAB1BaXJJYBHRKYk5pcioedeUZqak5+D2J5CkFhlEwCkbBKBjkAAAyG1ofAAYAAA==';


  // clear existing mocks
  nock.cleanAll();
  // and create mock for an HTTP redirect
  const scope = nock(origin)
    .persist()
    .get(/\/node-pre-gyp\/node-pre-gyp-test-app1\/v0.1.0\/Release\/node-v\d+-\S+.tar.gz/)
    .reply(302, '', {
      'Location': `${origin}/otherapp.tar.gz`
    })
    .get('/otherapp.tar.gz')
    .reply(200, Buffer.from(targz, 'base64'));

  const opts = {
    opts: {
      'build-from-source': false,
      'update-binary': true
    }
  };

  // cd into app directory
  process.chdir('test/app1');

  // get data from package.json
  opts.package_json = JSON.parse(fs.readFileSync('./package.json'));
  // data in package.json may be changed from mock to real bucket by user.
  // make sure host is always pointing to the mocked bucket as set above
  opts.package_json.binary.host = origin;

  // run the command by calling the function
  install(opts, [], (err) => {
    t.ifError(err); // worked fine
    t.ok(scope.isDone()); // all mocks consumed
    nock.cleanAll(); // clean this mock
    t.end();
  });
});

test('download install calls back only after the binary is fully written', (t) => {
  const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';
  const appDir = path.join(__dirname, 'app1');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'npg-download-'));
  // random bytes so gzip can't shrink the tarball: the response body then ends
  // well before tar has written everything to disk (see #1009)
  const data = crypto.randomBytes(5 * 1024 * 1024);
  fs.mkdirSync(path.join(work, 'pkg'));
  fs.writeFileSync(path.join(work, 'pkg', 'big.bin'), data);
  const tarball = path.join(work, 'pkg.tar.gz');

  tar.create({ gzip: true, file: tarball, cwd: work }, ['pkg']).then(() => {
    nock.cleanAll();
    const scope = nock(origin)
      .get(/\/node-pre-gyp\/node-pre-gyp-test-app1\/v0.1.0\/Release\/node-v\d+-\S+.tar.gz/)
      .reply(200, fs.readFileSync(tarball));

    process.chdir(appDir);
    const opts = {
      opts: {
        'build-from-source': false,
        'update-binary': true
      }
    };
    opts.package_json = JSON.parse(fs.readFileSync('./package.json'));
    opts.package_json.binary.host = origin;

    install(opts, [], (err) => {
      t.ifError(err);
      t.ok(scope.isDone());
      const extracted = path.join(appDir, 'lib', 'binding', 'big.bin');
      t.equal(fs.statSync(extracted).size, data.length, 'binary is fully written when install calls back');
      fs.rmSync(extracted, { force: true });
      fs.rmSync(work, { recursive: true, force: true });
      nock.cleanAll();
      t.end();
    });
  }, t.end);
});

test('should escape every plus in the url', (t) => {
  // always use mock host for this test
  const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';

  nock.cleanAll();
  const requested = [];
  nock(origin)
    .get(() => true)
    .reply((uri) => {
      requested.push(uri);
      return [404];
    });

  const opts = {
    opts: {
      'build-from-source': false,
      'update-binary': true
    }
  };

  opts.package_json = JSON.parse(fs.readFileSync('./package.json'));
  opts.package_json.version = '0.1.0+build.1';
  opts.package_json.binary.host = origin;
  opts.package_json.binary.remote_path = './{version}+{build}';
  opts.package_json.binary.package_name = '{module_name}-{version}+{build}.tar.gz';

  install(opts, [], (err) => {
    t.ok(err, 'the mock has no binary');
    t.deepEqual(requested, ['/0.1.0%2Bbuild.1/app1-0.1.0%2Bbuild.1.tar.gz']);
    nock.cleanAll(); // clean this mock
    t.end();
  });
});

// A plain local server, so the request options built by fetch_with_redirects reach a real socket.
function with_local_server(host, handler, onListening, onUnavailable) {
  const server = http.createServer(handler);
  server.once('error', onUnavailable);
  server.listen(0, host, () => onListening(server, server.address().port));
}

test('fetch_with_redirects should reach an IPv6 literal host', (t) => {
  with_local_server('::1', (req, res) => res.end('ok'), (server, port) => {
    install.fetch_with_redirects(`http://[::1]:${port}/binary.tar.gz`, {}, 10, (err, res) => {
      t.ifError(err);
      t.equal(res && res.statusCode, 200);
      if (res) res.resume();
      server.close(() => t.end());
    });
  }, () => {
    t.skip('no IPv6 loopback on this machine');
    t.end();
  });
});

test('fetch_with_redirects should send the credentials of the url', (t) => {
  let authorization;
  with_local_server('127.0.0.1', (req, res) => {
    authorization = req.headers.authorization;
    res.end('ok');
  }, (server, port) => {
    install.fetch_with_redirects(`http://us%20er:p%40ss@127.0.0.1:${port}/binary.tar.gz`, {}, 10, (err, res) => {
      t.ifError(err);
      t.equal(authorization, 'Basic ' + Buffer.from('us er:p@ss').toString('base64'));
      if (res) res.resume();
      server.close(() => t.end());
    });
  }, t.end);
});

test('fetch_with_redirects should report an invalid redirect location', (t) => {
  with_local_server('127.0.0.1', (req, res) => {
    res.writeHead(302, { Location: 'http://[invalid' });
    res.end();
  }, (server, port) => {
    install.fetch_with_redirects(`http://127.0.0.1:${port}/binary.tar.gz`, {}, 10, (err) => {
      t.ok(err, 'the error reaches the callback instead of being thrown');
      t.match(err && err.message, /Invalid redirect location/);
      server.close(() => t.end());
    });
  }, t.end);
});

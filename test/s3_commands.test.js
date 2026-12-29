'use strict';

/**
 * test how publish, unpublish and info handle s3 responses. These go through
 * the real s3 client (with nock serving the responses) and not through
 * lib/mock/s3.js, so the errors have the shape the client gives them.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const test = require('tape');
const nock = require('nock');
const publish = require('../lib/publish.js');
const unpublish = require('../lib/unpublish.js');
const info = require('../lib/info.js');
const versioning = require('../lib/util/versioning.js');

const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';
const tarball = '/test/v0.1.0/test.tar.gz';

const gyp = {
  opts: {},
  package_json: {
    name: 'test',
    main: 'test.js',
    version: '0.1.0',
    binary: {
      module_name: 'test',
      module_path: './lib/binding/',
      host: origin,
      remote_path: './{name}/v{version}/',
      package_name: '{module_name}.tar.gz'
    }
  }
};

const env = {
  AWS_ACCESS_KEY_ID: 'mock-key',
  AWS_SECRET_ACCESS_KEY: 'mock-secret',
  node_pre_gyp_mock_s3: undefined
};
const orig_env = {};
const orig_dir = process.cwd();
let scratch;

function set_env(values) {
  Object.keys(values).forEach((key) => {
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  });
}

test('setup', (t) => {
  Object.keys(env).forEach((key) => {
    orig_env[key] = process.env[key];
  });
  set_env(env);
  nock.cleanAll();

  // publish needs a staged tarball
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'npg-s3-commands-'));
  process.chdir(scratch);
  const staged = versioning.evaluate(gyp.package_json, gyp.opts).staged_tarball;
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, 'tarball');
  t.end();
});

test('publish uploads when the binary is not on s3 yet', (t) => {
  const scope = nock(origin)
    .head(tarball).reply(404)
    .put(tarball).query(true).reply(200);

  publish(gyp, [], (err) => {
    t.ifError(err);
    t.ok(scope.isDone(), 'the binary was uploaded');
    nock.cleanAll();
    t.end();
  });
});

test('publish does not overwrite an existing binary', (t) => {
  const put = nock(origin).put(tarball).query(true).reply(200);
  nock(origin).head(tarball).reply(200);

  publish(gyp, [], (err) => {
    t.ok(err && err.message.startsWith('Failed publishing to'), 'publish is refused');
    t.notOk(put.isDone(), 'nothing was uploaded');
    nock.cleanAll();
    t.end();
  });
});

test('unpublish removes an existing binary', (t) => {
  const scope = nock(origin)
    .head(tarball).reply(200)
    .delete(tarball).query(true).reply(204);

  unpublish(gyp, [], (err) => {
    t.ifError(err);
    t.ok(scope.isDone(), 'the binary was removed');
    nock.cleanAll();
    t.end();
  });
});

test('unpublish succeeds when the binary is not on s3', (t) => {
  const del = nock(origin).delete(tarball).query(true).reply(204);
  nock(origin).head(tarball).reply(404);

  unpublish(gyp, [], (err) => {
    t.ifError(err);
    t.notOk(del.isDone(), 'nothing was removed');
    nock.cleanAll();
    t.end();
  });
});

[['publish', publish], ['unpublish', unpublish]].forEach(([name, command]) => {
  test(`${name} stops when access is denied`, (t) => {
    const write = nock(origin).intercept(tarball, name === 'publish' ? 'PUT' : 'DELETE').query(true).reply(200);
    nock(origin).head(tarball).reply(403);

    command(gyp, [], (err) => {
      t.equal(err && err.$metadata && err.$metadata.httpStatusCode, 403, 'the s3 error is passed on');
      t.notOk(write.isDone(), 'nothing was changed on s3');
      nock.cleanAll();
      t.end();
    });
  });

  test(`${name} stops on a network error`, (t) => {
    const write = nock(origin).intercept(tarball, name === 'publish' ? 'PUT' : 'DELETE').query(true).reply(200);
    // the s3 client retries these
    nock(origin).persist().head(tarball).replyWithError({ code: 'ECONNRESET', message: 'socket hang up' });

    command(gyp, [], (err) => {
      t.equal(err && err.code, 'ECONNRESET', 'the network error is passed on');
      t.notOk(write.isDone(), 'nothing was changed on s3');
      nock.cleanAll();
      t.end();
    });
  });
});

test('info lists the published binaries', (t) => {
  nock(origin).get('/').query(true)
    .reply(200, '<ListBucketResult><Contents><Key>test/v0.1.0/test.tar.gz</Key></Contents></ListBucketResult>');

  const output = t.capture(console, 'log');
  info(gyp, [], (err) => {
    output.restore();
    t.ifError(err);
    t.deepEqual(output().map((call) => call.args), [['test/v0.1.0/test.tar.gz']]);
    nock.cleanAll();
    t.end();
  });
});

test('info reports when there are no published binaries', (t) => {
  nock(origin).get('/').query(true)
    .reply(200, '<ListBucketResult><Name>npg-mock-bucket</Name></ListBucketResult>');

  const output = t.capture(console, 'error');
  info(gyp, [], (err) => {
    output.restore();
    t.ifError(err);
    t.ok(output()[0].args[0].startsWith('[test] Not found: No objects at'), 'says there are no objects');
    nock.cleanAll();
    t.end();
  });
});

test('info reports a not found response', (t) => {
  nock(origin).get('/').query(true).reply(404);

  info(gyp, [], (err) => {
    t.ok(err && err.message.startsWith('[test] Not found:'), 'the error says not found');
    nock.cleanAll();
    t.end();
  });
});

test('info passes on an access denied error', (t) => {
  nock(origin).get('/').query(true)
    .reply(403, '<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');

  info(gyp, [], (err) => {
    t.equal(err && err.name, 'AccessDenied');
    nock.cleanAll();
    t.end();
  });
});

test('cleanup', (t) => {
  process.chdir(orig_dir);
  fs.rmSync(scratch, { recursive: true, force: true });
  set_env(orig_env);
  t.end();
});

'use strict';

module.exports = exports = install;

exports.usage = 'Attempts to install pre-built binary for module';

const fs = require('fs');
const path = require('path');
const log = require('./util/log.js');
const existsAsync = fs.exists || path.exists;
const versioning = require('./util/versioning.js');
const napi = require('./util/napi.js');
const s3_setup = require('./util/s3_setup.js');
const url = require('url');
const https = require('https');
const http = require('http');
const tar = require('tar');

let npgVersion = 'unknown';
try {
  // Read own package.json to get the current node-pre-pyp version.
  const ownPackageJSON = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
  npgVersion = JSON.parse(ownPackageJSON).version;
} catch {
  // do nothing
}

const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_DELAY = 1000;
const MAX_RETRY_DELAY = 30000;
const DEFAULT_TIMEOUT = 30000;

/**
 * Network error codes worth retrying, as set on the system errors emitted by Node's http/https request. ENOTFOUND is deliberately excluded: a DNS miss is almost always a misconfigured binary.host, so
 * retrying it only delays the fallback-to-build. EAI_AGAIN is included because it is explicitly a temporary failure.
 */
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH'
]);

/**
 * Determines whether an HTTP status is worth retrying. 429 is rate limiting and 5xx is server-side, both transient.
 *
 * @param {number} status HTTP status code from the response.
 * @returns {boolean} True if the request should be retried.
 */
function is_retryable_status(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Determines whether a request error is transient. Matches the timeout types (fetch_with_redirects tags its header
 * timeout as 'request-timeout'), the known transient system codes, and a bare socket hangup, which can surface with
 * no usable code.
 *
 * @param {Error} err Error emitted by the request.
 * @returns {boolean} True if the request should be retried.
 */
function is_retryable_error(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return false;
  if (err.type === 'request-timeout' || err.type === 'body-timeout') return true;
  if (RETRYABLE_NETWORK_CODES.has(err.code)) return true;
  if (typeof err.message === 'string' && err.message.includes('socket hang up')) return true;
  return false;
}

/**
 * Calculates an exponential backoff delay using full jitter, so the sleep is uniform in [0, base * 2^attempt] up to
 * MAX_RETRY_DELAY.
 *
 * @param {number} attempt Zero-based index of the retry about to be made.
 * @param {number} baseDelay Base delay in milliseconds.
 * @returns {number} Delay in milliseconds to wait before the next attempt.
 */
function backoff_delay(attempt, baseDelay) {
  const ceiling = Math.min(baseDelay * Math.pow(2, attempt), MAX_RETRY_DELAY);
  return Math.floor(Math.random() * ceiling);
}

/**
 * Promisified setTimeout.
 *
 * @param {number} ms Milliseconds to wait.
 * @returns {Promise<void>} Resolves once the delay has elapsed.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolves download retry settings, mirroring how proxy and cafile are sourced: an explicit option wins, then the
 * npm-inherited config, then the default.
 *
 * Values arriving from npm_config_* are arbitrary strings, so each is range-checked after parsing. An unparseable or
 * negative value falls back to its default. Note that 0 is meaningful and is honoured for all three: no retries, no
 * backoff and no timeout.
 *
 * @param {Object} opts Options object as built by versioning.evaluate and topped up by install().
 * @returns {{retries: number, retryDelay: number, timeout: number}} Validated retry settings.
 */
function resolve_retry_opts(opts) {
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');

  const rawRetries = pick(opts.retries, opts.node_pre_gyp_retries, process.env.node_pre_gyp_retries);
  const rawDelay = pick(opts.retry_delay, opts.node_pre_gyp_retry_delay, process.env.node_pre_gyp_retry_delay);
  const rawTimeout = pick(opts.timeout, opts.node_pre_gyp_timeout, process.env.node_pre_gyp_timeout);

  let retries = rawRetries === undefined ? DEFAULT_RETRIES : parseInt(rawRetries, 10);
  let retryDelay = rawDelay === undefined ? DEFAULT_RETRY_DELAY : parseInt(rawDelay, 10);
  let timeout = rawTimeout === undefined ? DEFAULT_TIMEOUT : parseInt(rawTimeout, 10);

  if (!Number.isFinite(retries) || retries < 0) retries = DEFAULT_RETRIES;
  if (!Number.isFinite(retryDelay) || retryDelay < 0) retryDelay = DEFAULT_RETRY_DELAY;
  if (!Number.isFinite(timeout) || timeout < 0) timeout = DEFAULT_TIMEOUT;

  return { retries, retryDelay, timeout };
}

/**
 * Performs the binary download request with bounded retries and exponential backoff.
 *
 * Only the request and its status are retried, never the body stream: once the response is handed back and piped into
 * tar, partial files exist on disk and a second attempt would extract over a half-written tree. See place_binary.
 *
 * @param {string} sanitized URL to download from.
 * @param {Object} fetchOpts Options passed through to fetch_with_redirects, such as headers, agent, ca and timeout.
 * @param {{retries: number, retryDelay: number}} retryOpts Retry settings from resolve_retry_opts.
 * @returns {Promise<import('http').IncomingMessage>} Resolves with the response stream (any status not retried).
 * @throws {Error} The last error encountered once attempts are exhausted; carries statusCode for HTTP failures.
 */
async function fetch_with_retry(sanitized, fetchOpts, retryOpts) {
  const { retries, retryDelay } = retryOpts;
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const delay = backoff_delay(attempt - 1, retryDelay);
      log.warn('install',
        `retrying download (attempt ${attempt + 1}/${retries + 1}) in ${delay}ms: ${lastError}`);
      await sleep(delay);
    }

    let res;
    try {
      res = await new Promise((resolve, reject) => {
        fetch_with_redirects(sanitized, fetchOpts, 10, (err, response) => {
          if (err) return reject(err);
          resolve(response);
        });
      });
    } catch (e) {
      if (attempt < retries && is_retryable_error(e)) {
        lastError = e.message;
        continue;
      }
      throw e;
    }

    if (!is_retryable_status(res.statusCode)) {
      return res;
    }

    // Drain the body so the socket is released before retrying.
    res.resume();

    lastError = `response status ${res.statusCode} ${res.statusMessage}`;
    if (attempt >= retries) {
      const err = new Error(`response status ${res.statusCode} ${res.statusMessage} on ${sanitized}`);
      err.statusCode = res.statusCode;
      throw err;
    }
  }

  // Unreachable: every path above either returns or throws. Guards against a future edit breaking that invariant.
  throw new Error(`download failed after ${retries + 1} attempts: ${lastError}`);
}

function place_binary_authenticated(opts, targetDir, callback) {
  log.info('install', 'Attempting authenticated S3 download');

  // Check if AWS credentials are available
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    const err = new Error('Binary is private but AWS credentials not found. Please configure AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables, or use --fallback-to-build to compile from source.');
    err.statusCode = 403;
    return callback(err);
  }

  try {
    const config = s3_setup.detect(opts);
    const s3 = s3_setup.get_s3(config);
    const key_name = url.resolve(config.prefix, opts.package_name);

    log.info('install', 'Downloading from S3:', config.bucket, key_name);

    const s3_opts = {
      Bucket: config.bucket,
      Key: key_name
    };

    s3.getObject(s3_opts, (err, data) => {
      if (err) {
        log.error('install', 'Authenticated S3 download failed:', err.message);
        return callback(err);
      }

      log.info('install', 'Authenticated download successful, extracting...');

      const { Readable } = require('stream');
      const dataStream = Readable.from(data.Body);

      let extractions = 0;
      const countExtractions = (entry) => {
        extractions += 1;
        log.info('install', `unpacking ${entry.path}`);
      };

      extract(dataStream, targetDir, countExtractions)
        .then(() => {
          log.info('install', `extracted file count: ${extractions}`);
          callback();
        }, callback);
    });
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && e.message.includes('@aws-sdk/client-s3')) {
      const err = new Error('Binary is private and requires @aws-sdk/client-s3 for authenticated download. Please run: npm install @aws-sdk/client-s3');
      err.statusCode = 403;
      return callback(err);
    }
    log.error('install', 'Error setting up authenticated download:', e.message);
    callback(e);
  }
}

/**
 * Downloads a URL following redirects, using Node's built-in http/https modules.
 * Calls back with (err, IncomingMessage) — the response is a Readable stream
 * that can be .pipe()'d directly.
 *
 * @param {string} uri
 * When opts.timeout is a positive number, the request fails with a 'request-timeout' error if the response headers
 * have not arrived within that many milliseconds. The body is not covered, so a slow but progressing download is
 * never cut off mid-stream.
 *
 * @param {string} uri
 * @param {{ headers?: object, agent?: object, ca?: string|Buffer, timeout?: number }} opts
 * @param {number} maxRedirects
 * @param {(err: Error|null, res?: import('http').IncomingMessage) => void} callback
 */
function fetch_with_redirects(uri, opts, maxRedirects, callback) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return callback(new Error(`Invalid URL: ${uri}`));
  }

  // The URL carries credentials percent-encoded, while the auth option expects them decoded.
  let auth;
  if (parsed.username || parsed.password) {
    try {
      auth = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
    } catch {
      return callback(new Error(`Invalid credentials in URL for host: ${parsed.host}`));
    }
  }

  const mod = parsed.protocol === 'https:' ? https : http;
  const reqOpts = {
    // URL.hostname keeps the brackets of an IPv6 literal, which the request options must not have.
    hostname: parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.pathname + parsed.search,
    auth,
    headers: opts.headers || {},
    agent: opts.agent || undefined,
    ca: opts.ca || undefined
  };

  let timer;
  const req = mod.get(reqOpts, (res) => {
    clearTimeout(timer);
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume(); // release socket
      if (maxRedirects === 0) {
        return callback(new Error('Too many redirects'));
      }
      let next;
      try {
        next = new URL(res.headers.location, uri).href;
      } catch {
        return callback(new Error(`Invalid redirect location: ${res.headers.location}`));
      }
      return fetch_with_redirects(next, opts, maxRedirects - 1, callback);
    }
    callback(null, res);
  });

  req.on('error', (err) => {
    clearTimeout(timer);
    callback(err);
  });

  if (opts.timeout > 0) {
    timer = setTimeout(() => {
      const err = new Error(`network timeout at: ${uri}`);
      err.type = 'request-timeout';
      req.destroy(err);
    }, opts.timeout);
  }
}

exports.fetch_with_redirects = fetch_with_redirects;

function place_binary(uri, targetDir, opts, callback) {
  log.log('GET', uri);

  // Try getting version info from the currently running npm.
  const envVersionInfo = process.env.npm_config_user_agent ||
        'node ' + process.version;

  const sanitized = uri.replaceAll('+', '%2B');

  let ca;
  if (opts.cafile) {
    try {
      ca = fs.readFileSync(opts.cafile);
    } catch (e) {
      return callback(e);
    }
  } else if (opts.ca) {
    ca = opts.ca;
  }

  const proxyUrl = opts.proxy ||
                    process.env.http_proxy ||
                    process.env.HTTP_PROXY ||
                    process.env.npm_config_proxy;
  let agent;
  if (proxyUrl) {
    const { HttpsProxyAgent } = require('https-proxy-agent');
    agent = new HttpsProxyAgent(proxyUrl);
    log.log('download', `proxy agent configured using: "${proxyUrl}"`);
  }

  const retryOpts = resolve_retry_opts(opts);

  // The timeout covers the response headers only because the body is piped rather than buffered, so a slow but
  // progressing tarball download is never killed mid-stream.
  fetch_with_retry(sanitized, {
    headers: { 'User-Agent': 'node-pre-gyp (v' + npgVersion + ', ' + envVersionInfo + ')' },
    agent,
    ca,
    timeout: retryOpts.timeout
  }, retryOpts)
    .then((res) => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      if (!ok) {
        res.resume(); // release socket
        // If we get 403 Forbidden, the binary might be private - try authenticated download
        if (res.statusCode === 403) {
          log.info('install', 'Received 403 Forbidden - attempting authenticated download');
          // Call place_binary_authenticated and return a special marker
          // to prevent the promise chain from calling callback again
          place_binary_authenticated(opts, targetDir, callback);
          return { authenticated: true };
        }
        const err = new Error(`response status ${res.statusCode} ${res.statusMessage} on ${sanitized}`);
        // print_fallback_error branches on statusCode for its "Tried to download(N)" diagnostic.
        err.statusCode = res.statusCode;
        throw err;
      }

      // Committed from here: the body streams into tar, so a mid-stream failure leaves partial files in
      // targetDir and is not safe to retry without extracting to a temp dir first.
      let extractions = 0;
      const countExtractions = (entry) => {
        extractions += 1;
        log.info('install', `unpacking ${entry.path}`);
      };

      return extract(res, targetDir, countExtractions)
        .then(() => `extracted file count: ${extractions}`);
    })
    .then((text) => {
      if (text && text.authenticated) {
        return; // Don't call callback - place_binary_authenticated will handle it
      }
      log.info(text);
      callback();
    })
    .catch((e) => {
      log.error(`install ${e.message}`);
      callback(e);
    });
}

function extract(input, to, onEntry) {
  return fs.promises.mkdir(to, { recursive: true }).then(() => tar.extract({
    input,
    cwd: to,
    strip: 1,
    onEntry
  }));
}

function extract_from_local(from, targetDir, callback) {
  if (!fs.existsSync(from)) {
    return callback(new Error('Cannot find file ' + from));
  }
  log.info('Found local file to extract from ' + from);

  // extract helpers
  let extractCount = 0;
  function countExtractions(entry) {
    extractCount += 1;
    log.info('install', 'unpacking ' + entry.path);
  }
  function afterExtract() {
    if (extractCount === 0) {
      return callback(new Error('There was a fatal problem while extracting the tarball'));
    }
    log.info('tarball', 'done parsing tarball');
    callback();
  }

  extract(fs.createReadStream(from), targetDir, countExtractions)
    .then(() => afterExtract(), callback);
}

function do_build(gyp, argv, callback) {
  const args = ['rebuild'].concat(argv);
  gyp.todo.push({ name: 'build', args: args });
  process.nextTick(callback);
}

function print_fallback_error(err, opts, package_json) {
  const fallback_message = ' (falling back to source compile with node-gyp)';
  let full_message;
  if (err.statusCode !== undefined) {
    // If we got a network response it but failed to download
    // it means remote binaries are not available, so let's try to help
    // the user/developer with the info to debug why
    full_message = 'Pre-built binaries not found for ' + package_json.name + '@' + package_json.version;
    full_message += ' and ' + opts.runtime + '@' + (opts.target || process.versions.node) + ' (' + opts.node_abi + ' ABI, ' + opts.libc + ')';
    full_message += fallback_message;
    log.warn('Tried to download(' + err.statusCode + '): ' + opts.hosted_tarball);
    log.warn(full_message);
    log.error(err.message);
  } else {
    // If we do not have a statusCode that means an unexpected error
    // happened and prevented an http response, so we output the exact error
    full_message = 'Pre-built binaries not installable for ' + package_json.name + '@' + package_json.version;
    full_message += ' and ' + opts.runtime + '@' + (opts.target || process.versions.node) + ' (' + opts.node_abi + ' ABI, ' + opts.libc + ')';
    full_message += fallback_message;
    log.warn(full_message);
    log.warn('Hit error ' + err.message);
  }
}

//
// install
//
function install(gyp, argv, callback) {
  const package_json = gyp.package_json;
  const napi_build_version = napi.get_napi_build_version_from_command_args(argv);
  const source_build = gyp.opts['build-from-source'] || gyp.opts.build_from_source;
  const update_binary = gyp.opts['update-binary'] || gyp.opts.update_binary;
  const should_do_source_build = source_build === package_json.name || (source_build === true || source_build === 'true');
  if (should_do_source_build) {
    log.info('build', 'requesting source compile');
    return do_build(gyp, argv, callback);
  } else {
    const fallback_to_build = gyp.opts['fallback-to-build'] || gyp.opts.fallback_to_build;
    let should_do_fallback_build = fallback_to_build === package_json.name || (fallback_to_build === true || fallback_to_build === 'true');
    // but allow override from npm
    if (process.env.npm_config_argv) {
      const cooked = JSON.parse(process.env.npm_config_argv).cooked;
      const match = cooked.indexOf('--fallback-to-build');
      if (match > -1 && cooked.length > match && cooked[match + 1] === 'false') {
        should_do_fallback_build = false;
        log.info('install', 'Build fallback disabled via npm flag: --fallback-to-build=false');
      }
    }
    let opts;
    try {
      opts = versioning.evaluate(package_json, gyp.opts, napi_build_version);
    } catch (err) {
      return callback(err);
    }

    opts.ca = gyp.opts.ca;
    opts.cafile = gyp.opts.cafile;
    // versioning.evaluate() builds a fresh opts object and drops anything it does not read, so these must be
    // copied across explicitly or the flags silently become no-ops.
    opts.retries = gyp.opts.retries;
    opts.retry_delay = gyp.opts.retry_delay;
    opts.timeout = gyp.opts.timeout;
    opts.node_pre_gyp_retries = gyp.opts.node_pre_gyp_retries;
    opts.node_pre_gyp_retry_delay = gyp.opts.node_pre_gyp_retry_delay;
    opts.node_pre_gyp_timeout = gyp.opts.node_pre_gyp_timeout;

    const from = opts.hosted_tarball;
    const to = opts.module_path;
    const binary_module = path.join(to, opts.module_name + '.node');
    existsAsync(binary_module, (found) => {
      if (!update_binary) {
        if (found) {
          console.log('[' + package_json.name + '] Success: "' + binary_module + '" already installed');
          console.log('Pass --update-binary to reinstall or --build-from-source to recompile');
          return callback();
        }
        log.info('check', 'checked for "' + binary_module + '" (not found)');
      }

      fs.promises.mkdir(to, { recursive: true }).then(() => {
        const fileName = from.startsWith('file://') && from.slice('file://'.length);
        if (fileName) {
          extract_from_local(fileName, to, after_place);
        } else {
          place_binary(from, to, opts, after_place);
        }
      }).catch((err) => {
        after_place(err);
      });

      function after_place(err) {
        if (err && should_do_fallback_build) {
          print_fallback_error(err, opts, package_json);
          return do_build(gyp, argv, callback);
        } else if (err) {
          return callback(err);
        } else {
          console.log('[' + package_json.name + '] Success: "' + binary_module + '" is installed via remote');
          return callback();
        }
      }
    });
  }
}

// setting an environment variable: node_pre_gyp_mock_s3 to any value
// enables intercepting outgoing http requests to s3 (using nock) and
// serving them from a mocked S3 file system (using mock-aws-s3)
if (process.env.node_pre_gyp_mock_s3) {
  require('./mock/http')();
}

/**
 * Pure helpers exposed for unit testing the retry decision table without standing up an HTTP round-trip for every
 * case. Not part of the public API.
 */
module.exports.__test = {
  resolve_retry_opts,
  is_retryable_status,
  is_retryable_error,
  backoff_delay,
  DEFAULT_RETRIES,
  DEFAULT_RETRY_DELAY,
  DEFAULT_TIMEOUT,
  MAX_RETRY_DELAY
};

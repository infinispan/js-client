#!/usr/bin/env node
'use strict';

// Downloads the optional server modules required by the tests into
// out/server-lib. The directory is mounted read-only at
// /opt/infinispan/server/lib in every server container, so a single upstream
// image can be used instead of building one image per Compose service.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LIB_DIR = path.join(ROOT, 'out', 'server-lib');
const M2_DIR = path.join(ROOT, 'out', 'm2');
const VERSION_FILE = path.join(LIB_DIR, '.version');

// Modules needed by the tests. The JSON POJO transcoder is bundled before
// Infinispan 16.3 and an optional module from 16.3 onwards.
const MODULES = [
  'org.openjdk.nashorn:nashorn-core:15.4',
  'org.ow2.asm:asm:9.4',
  'org.ow2.asm:asm-commons:9.4',
  'org.ow2.asm:asm-tree:9.4',
  'org.ow2.asm:asm-util:9.4'
];

function docker(args, options) {
  return execFileSync('docker', args, Object.assign({ stdio: 'inherit' }, options));
}

// Use the image configured in docker-compose.yml so the modules always match
// the servers that the tests will start.
function resolveImage() {
  var output = execFileSync(
    'docker',
    ['compose', '-p', 'ispn-test', 'config', '--images'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  var images = Array.from(new Set(output.split(/\r?\n/).map(function(line) {
    return line.trim();
  }).filter(Boolean)));
  if (images.length !== 1) {
    throw new Error('Expected a single server image, found: ' + images.join(', '));
  }
  return images[0];
}

function ensureImage(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
  } catch (_) {
    docker(['pull', image]);
  }
}

function resolveVersion(image) {
  var version = '';
  try {
    version = execFileSync(
      'docker',
      ['image', 'inspect', '--format', '{{index .Config.Labels "version"}}', image],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
  } catch (_) { /* fall back to asking the server */ }

  if (!version) {
    var output = execFileSync(
      'docker',
      ['run', '--rm', '--entrypoint', '/opt/infinispan/bin/server.sh', image, '--version'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    var match = output.match(/^Infinispan Server (\S+)/m);
    if (match) version = match[1];
  }

  if (!version) {
    throw new Error('Unable to determine the Infinispan version of ' + image);
  }
  return version;
}

function atLeast(version, major, minor) {
  var parts = version.split('.').map(function(part) {
    return parseInt(part, 10) || 0;
  });
  return parts[0] > major || (parts[0] === major && parts[1] >= minor);
}

function modulesFor(version) {
  var modules = MODULES.slice();
  if (atLeast(version, 16, 3)) {
    modules.push('org.infinispan:infinispan-json-pojo-transcoder:' + version);
  }
  return modules;
}

function artifactFile(coordinates) {
  var parts = coordinates.split(':');
  return parts[1] + '-' + parts[2] + '.jar';
}

function isCached(version, modules) {
  try {
    if (fs.readFileSync(VERSION_FILE, 'utf8').trim() !== version) return false;
    return modules.every(function(coordinates) {
      return fs.existsSync(path.join(LIB_DIR, artifactFile(coordinates)));
    });
  } catch (_) {
    return false;
  }
}

function install(image, modules) {
  // The library directory is a bind mount, so it cannot be removed from
  // inside the container. Clear it here to avoid stale modules from a
  // different server version.
  fs.rmSync(LIB_DIR, { recursive: true, force: true });
  fs.mkdirSync(LIB_DIR, { recursive: true });
  fs.mkdirSync(M2_DIR, { recursive: true });

  var args = ['run', '--rm'];
  if (typeof process.getuid === 'function') {
    args.push('--user', process.getuid() + ':' + process.getgid());
  }
  args.push(
    '-v', LIB_DIR + ':/opt/infinispan/server/lib',
    '-v', M2_DIR + ':/opt/infinispan/.m2',
    '--entrypoint', '/bin/sh',
    image, '-c', '/opt/infinispan/bin/cli.sh install -o ' + modules.join(' ')
  );
  docker(args);
}

function main() {
  var image = resolveImage();
  ensureImage(image);

  var version = resolveVersion(image);
  var modules = modulesFor(version);

  if (isCached(version, modules)) {
    console.log('Server modules for Infinispan %s already present in %s', version, LIB_DIR);
    return;
  }

  console.log('Installing server modules for Infinispan %s into %s...', version, LIB_DIR);
  install(image, modules);
  fs.writeFileSync(VERSION_FILE, version + '\n');
  console.log('Server modules ready.');
}

main();

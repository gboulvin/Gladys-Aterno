// -----------------------------------------------------------------------------
// The site description of the MyAterno box: http://<box>/f/TYDOM.dat.
//
// The MyAterno app stores there the devices it knows (`mesh.<network>.<zone>`
// for the heating zones), and the rooms the user made in the app. The box
// serves it on its local web server (port 80), without authentication.
//
// The file is small, flat XML; a tiny tokenizer reads it, which keeps the
// integration free of an XML dependency. Only what the integration uses is
// extracted, and anything unexpected is skipped, not trusted.
// -----------------------------------------------------------------------------

import http from 'node:http';

const MAX_SIZE = 1024 * 1024;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name) => {
    if (name[0] === '#') {
      const code =
        name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) && code > 0 && code < 0x110000
        ? String.fromCodePoint(code)
        : entity;
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
}

// Every opening / self-closing tag, with its attributes, and every closing tag.
function* tags(xml) {
  const pattern = /<(\/?)([A-Za-z_][\w.-]*)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
  for (const [, closing, name, rawAttributes, selfClosing] of xml.matchAll(pattern)) {
    const attributes = {};
    for (const [, key, value] of rawAttributes.matchAll(/([\w.:-]+)\s*=\s*"([^"]*)"/g)) {
      attributes[key] = decodeEntities(value);
    }
    yield { name, attributes, closing: closing === '/', selfClosing: selfClosing === '/' };
  }
}

/**
 * Read the heating zones and the rooms of a TYDOM.dat.
 * @param {string} xml
 * @returns {{ zones: { network: number, zone: number, name: string, room: string|null }[] }}
 */
export function parseSite(xml) {
  const zones = [];
  const rooms = new Map();
  let group = null;
  for (const tag of tags(String(xml ?? ''))) {
    if (tag.name === 'device') {
      const match = /^mesh\.(\d{1,2})\.(\d{1,2})$/.exec(tag.attributes.id ?? '');
      if (!tag.closing && match && tag.attributes.type === 'X3D HVAC' && Number(match[2]) < 16) {
        zones.push({
          network: Number(match[1]),
          zone: Number(match[2]),
          id: tag.attributes.id,
          name: tag.attributes.name ?? '',
        });
      }
    } else if (tag.name === 'group') {
      group = tag.closing || tag.selfClosing ? null : tag.attributes;
    } else if (tag.name === 'devicectx' && group?.type === 'room' && tag.attributes.ref) {
      if (!rooms.has(tag.attributes.ref)) {
        rooms.set(tag.attributes.ref, group.name ?? null);
      }
    }
  }
  return {
    zones: zones.map(({ network, zone, id, name }) => ({
      network,
      zone,
      name,
      room: rooms.get(id) ?? null,
    })),
  };
}

/** Download TYDOM.dat from the box. */
export function fetchSite(host, { port = 80, timeout = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host, port, path: '/f/TYDOM.dat', timeout, headers: { Accept: 'text/xml' } },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`TYDOM.dat: HTTP ${response.statusCode}`));
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_SIZE) {
            request.destroy(new Error('TYDOM.dat is too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        response.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error(`No answer from ${host}`)));
    request.on('error', reject);
  });
}

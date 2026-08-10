// xmp.js — build and update the XMP packet.
//
// XMP is where the fields that have no EXIF tag live (location, film stock as a
// searchable keyword) and where accented text is authoritative, since EXIF's
// ASCII fields are only ever a best-effort mirror.
//
// We do NOT parse the packet into a DOM. Instead we surgically remove the
// properties this tool owns and re-emit them, leaving every other property in
// the file untouched. Scanner software writes XMP too, and silently dropping it
// would be data loss.
//
// Two rules here are load-bearing:
//
//   1. ALL user text is XML-escaped. An unescaped "&" in "Smith & Sons" makes
//      the packet malformed, and Lightroom rejects a malformed packet WHOLESALE
//      — you lose every field, not just that one.
//
//   2. Dates are never put through `new Date()`. `new Date('2024-05-01')` parses
//      as UTC midnight, which is 2024-04-30 in every US timezone. Dates stay
//      strings and are reformatted textually.

'use strict';

const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  dc: 'http://purl.org/dc/elements/1.1/',
  tiff: 'http://ns.adobe.com/tiff/1.0/',
  aux: 'http://ns.adobe.com/exif/1.0/aux/',
  photoshop: 'http://ns.adobe.com/photoshop/1.0/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  Iptc4xmpCore: 'http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/',
  photoToolset: 'https://photo-toolset.local/ns/1.0/'
};

// Every property this tool owns. Anything listed here is stripped from the
// incoming packet before we re-emit it, so re-tagging replaces rather than
// duplicates. Anything NOT listed here is preserved verbatim.
const MANAGED = [
  ['dc', 'creator'],
  ['dc', 'rights'],
  ['dc', 'subject'],
  ['tiff', 'Make'],
  ['tiff', 'Model'],
  ['aux', 'Lens'],
  ['photoshop', 'DateCreated'],
  ['Iptc4xmpCore', 'Location'],
  ['xmp', 'CreatorTool']
];

const XPACKET_ID = 'W5M0MpCehiHzreSzNTczkc9d';

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value) {
  return String(value)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// ---------------------------------------------------------------------------
// Reading an existing packet
// ---------------------------------------------------------------------------

// A packet in the wild may use any prefix for a given namespace URI. Resolve
// the prefixes actually declared in this file so our strip regexes match.
function prefixesFor(packet, uri) {
  const found = new Set();
  const re = /xmlns:([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(packet)) !== null) {
    if (m[2] === uri) found.add(m[1]);
  }
  return [...found];
}

// Read a simple (non-container) property value.
function readSimple(packet, uri, local) {
  for (const p of prefixesFor(packet, uri)) {
    const element = new RegExp(`<${p}:${local}(?:\\s[^>]*)?>([\\s\\S]*?)</${p}:${local}>`).exec(packet);
    if (element) return unescapeXml(element[1].trim());
    const attribute = new RegExp(`\\s${p}:${local}\\s*=\\s*"([^"]*)"`).exec(packet);
    if (attribute) return unescapeXml(attribute[1]);
  }
  return null;
}

// Read the dc:subject bag as a plain array of keyword strings.
function readKeywords(packet) {
  if (!packet) return [];
  for (const p of prefixesFor(packet, NS.dc)) {
    const block = new RegExp(`<${p}:subject(?:\\s[^>]*)?>([\\s\\S]*?)</${p}:subject>`).exec(packet);
    if (!block) continue;
    const items = [...block[1].matchAll(/<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g)];
    return items.map((i) => unescapeXml(i[1].trim())).filter(Boolean);
  }
  return [];
}

// Everything we previously wrote under our private namespace: the film stock we
// last added as a keyword, and any EXIF values we displaced.
function readPrivate(packet) {
  if (!packet) return { filmStock: null, original: {} };

  const original = {};
  for (const p of prefixesFor(packet, NS.photoToolset)) {
    const re = new RegExp(`${p}:original([A-Za-z]+)\\s*=\\s*"([^"]*)"`, 'g');
    let m;
    while ((m = re.exec(packet)) !== null) original[m[1]] = unescapeXml(m[2]);

    const el = new RegExp(`<${p}:original([A-Za-z]+)(?:\\s[^>]*)?>([\\s\\S]*?)</${p}:original\\1>`, 'g');
    while ((m = el.exec(packet)) !== null) original[m[1]] = unescapeXml(m[2].trim());
  }

  return { filmStock: readSimple(packet, NS.photoToolset, 'filmStock'), original };
}

// ---------------------------------------------------------------------------
// Stripping
// ---------------------------------------------------------------------------

function stripProperty(xml, prefix, local) {
  return xml
    .replace(new RegExp(`<${prefix}:${local}(?:\\s[^>]*)?>[\\s\\S]*?</${prefix}:${local}>`, 'g'), '')
    .replace(new RegExp(`<${prefix}:${local}(?:\\s[^>]*)?/>`, 'g'), '')
    .replace(new RegExp(`\\s${prefix}:${local}\\s*=\\s*"[^"]*"`, 'g'), '')
    .replace(new RegExp(`\\s${prefix}:${local}\\s*=\\s*'[^']*'`, 'g'), '');
}

function stripManaged(xml, packet) {
  let out = xml;
  for (const [ns, local] of MANAGED) {
    for (const prefix of new Set([ns, ...prefixesFor(packet, NS[ns])])) {
      out = stripProperty(out, prefix, local);
    }
  }
  // Our private namespace: strip every property under it, whatever it is named.
  for (const prefix of new Set(['photoToolset', ...prefixesFor(packet, NS.photoToolset)])) {
    out = out
      .replace(new RegExp(`<${prefix}:[A-Za-z][\\w]*(?:\\s[^>]*)?>[\\s\\S]*?</${prefix}:[A-Za-z][\\w]*>`, 'g'), '')
      .replace(new RegExp(`<${prefix}:[A-Za-z][\\w]*(?:\\s[^>]*)?/>`, 'g'), '')
      .replace(new RegExp(`\\s${prefix}:[A-Za-z][\\w]*\\s*=\\s*"[^"]*"`, 'g'), '')
      .replace(new RegExp(`\\s${prefix}:[A-Za-z][\\w]*\\s*=\\s*'[^']*'`, 'g'), '');
  }
  return out;
}

// Stripping our own properties leaves behind the empty <rdf:Description> we
// wrote last time. Without this, every re-tag nests one more empty shell and the
// packet is never stable. A Description carrying attributes we do not own (a
// Camera Raw setting, say) is left alone.
function dropEmptyDescriptions(xml) {
  const isOurs = (attributes) =>
    !(attributes || '').replace(/\srdf:about\s*=\s*("[^"]*"|'[^']*')/g, '').trim();

  return xml
    .replace(/<rdf:Description(\s[^>]*?)?>\s*<\/rdf:Description>/g, (match, attributes) =>
      isOurs(attributes) ? '' : match
    )
    .replace(/<rdf:Description(\s[^>]*?)?\/>/g, (match, attributes) =>
      isOurs(attributes) ? '' : match
    );
}

// Pull the contents of <rdf:RDF>...</rdf:RDF>, which is everything worth keeping.
function innerRdf(packet) {
  if (!packet) return '';
  const m = /<rdf:RDF(?:\s[^>]*)?>([\s\S]*)<\/rdf:RDF>/.exec(packet);
  return m ? m[1] : '';
}

// Namespace declarations can sit on x:xmpmeta or on rdf:RDF. We rebuild the
// outer shell, so hoist every declaration we find onto our own rdf:RDF or the
// preserved inner content would reference undeclared prefixes.
function harvestNamespaces(packet) {
  const declarations = new Map();
  if (packet) {
    const re = /xmlns:([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(packet)) !== null) {
      if (m[1] !== 'x' && !declarations.has(m[1])) declarations.set(m[1], m[2]);
    }
  }
  for (const [prefix, uri] of Object.entries(NS)) declarations.set(prefix, uri);
  return declarations;
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

const simple = (name, value) => (value ? `\n    <${name}>${escapeXml(value)}</${name}>` : '');

const altText = (name, value) =>
  value
    ? `\n    <${name}><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(value)}</rdf:li></rdf:Alt></${name}>`
    : '';

const seqText = (name, value) =>
  value ? `\n    <${name}><rdf:Seq><rdf:li>${escapeXml(value)}</rdf:li></rdf:Seq></${name}>` : '';

const bagText = (name, values) =>
  values.length
    ? `\n    <${name}><rdf:Bag>${values
        .map((v) => `<rdf:li>${escapeXml(v)}</rdf:li>`)
        .join('')}</rdf:Bag></${name}>`
    : '';

/**
 * Produce the XMP packet to write.
 *
 * @param existingXmp string|null   the packet already in the file
 * @param tags        normalised field values (see write-tags.js)
 * @param displaced   { [exifTagName]: string } EXIF values this write overwrote
 */
function buildXmp({ existingXmp = null, tags, displaced = {} }) {
  const previous = readPrivate(existingXmp);

  // Idempotent keyword merge. We remove exactly the film stock WE last wrote,
  // then add the new one. Keywords the user added in Lightroom are never
  // touched, and re-tagging never accumulates stale film stocks.
  let keywords = readKeywords(existingXmp);
  if (previous.filmStock) keywords = keywords.filter((k) => k !== previous.filmStock);
  if (tags.filmStock && !keywords.includes(tags.filmStock)) keywords.push(tags.filmStock);

  // The stash is captured exactly once, on the first tag. If photoToolset:version
  // is already present we have written this file before, so anything we would
  // "displace" now is our own value from last time — recording it would bury the
  // camera's real Make/Model under our own and grow the packet on every pass.
  const alreadyTagged = Boolean(readSimple(existingXmp, NS.photoToolset, 'version'));
  const original = alreadyTagged ? previous.original : displaced;

  const body = [
    seqText('dc:creator', tags.photographer),
    altText('dc:rights', tags.copyright),
    bagText('dc:subject', keywords),
    simple('tiff:Make', tags.cameraMake),
    simple('tiff:Model', tags.cameraModel),
    simple('aux:Lens', tags.lens),
    simple('Iptc4xmpCore:Location', tags.location),
    simple('photoshop:DateCreated', tags.shootDate),
    simple('xmp:CreatorTool', tags.software),
    simple('photoToolset:version', tags.software),
    simple('photoToolset:filmStock', tags.filmStock),
    ...Object.entries(original).map(([key, value]) => simple(`photoToolset:original${key}`, value))
  ].join('');

  const preserved = dropEmptyDescriptions(stripManaged(innerRdf(existingXmp), existingXmp || ''))
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();

  const declarations = harvestNamespaces(existingXmp);
  const xmlns = [...declarations]
    .map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`)
    .join('\n      ');

  return (
    `<?xpacket begin="\uFEFF" id="${XPACKET_ID}"?>\n` +
    `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="${escapeXml(tags.software || 'Photo Toolset')}">\n` +
    ` <rdf:RDF ${xmlns}>\n` +
    (preserved ? `  ${preserved}\n` : '') +
    `  <rdf:Description rdf:about="">${body}\n  </rdf:Description>\n` +
    ` </rdf:RDF>\n` +
    `</x:xmpmeta>\n` +
    `<?xpacket end="w"?>`
  );
}

module.exports = {
  NS,
  escapeXml,
  unescapeXml,
  readKeywords,
  readPrivate,
  readSimple,
  buildXmp
};

const EVENT_DATA_MAX = 4000;
const TRUNCATED = '{"truncated":true}';

/** Shrink the long values in a parsed JSON payload. */
function shorten(value) {
  if (typeof value === 'string' && value.length > 100) {
    return `${value.slice(0, 90)}…[cut ${value.length - 90} chars]`;
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 10).map(shorten);
    return value.length > 10 ? { items, more: value.length - items.length } : items;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, shorten(field)]));
  }
  return value;
}

/** Store up to 4000 UTF-8 bytes of event data, with SQL NULL for absent data. */
export function safeJsonStringify(data) {
  if (data == null) return null;
  const raw = JSON.stringify(data);
  if (raw === undefined) return null;
  if (Buffer.byteLength(raw) <= EVENT_DATA_MAX) return raw;

  const value = shorten(JSON.parse(raw));
  const fields = Array.isArray(value) ? { items: value } :
    value !== null && typeof value === 'object' ? value : { value };
  const compact = JSON.stringify({ ...fields, truncated: true });
  if (Buffer.byteLength(compact) <= EVENT_DATA_MAX) return compact;

  // When shrinking values is insufficient, fit the smallest fields first.
  const entries = Object.entries(fields)
    .filter(([key]) => key !== 'truncated')
    .map(([key, field]) => {
      const json = `,${JSON.stringify(key)}:${JSON.stringify(field)}`;
      return { json, bytes: Buffer.byteLength(json) };
    })
    .sort((a, b) => a.bytes - b.bytes);
  const parts = [TRUNCATED.slice(0, -1)];
  let bytes = TRUNCATED.length;
  for (const entry of entries) {
    if (bytes + entry.bytes > EVENT_DATA_MAX) break;
    parts.push(entry.json);
    bytes += entry.bytes;
  }
  return `${parts.join('')}}`;
}

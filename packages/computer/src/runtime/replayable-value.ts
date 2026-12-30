// Which values a replayable run can carry, and how its journal encodes them.
//
// The journal keeps what JSON can't hold in Cap'n Web's encoding. capnweb
// 0.13 can encode a Map, Set or RegExp and 0.12, which an app may have
// installed instead, can neither encode nor read one. So they're treated
// here as 0.12 treats them, whichever version is installed: refused, except
// in an error's fields, which are left out. An app gets the same answer from
// either version, and can move between them while a run waits.

import { serialize as serializeCapnweb } from "capnweb";

type Collection = Map<unknown, unknown> | Set<unknown> | RegExp;

/**
 * The first URL, which Workers RPC can't carry, or Map, Set or RegExp, which the journal doesn't
 * keep, in a value. A Map, Set or RegExp in an error's fields doesn't count, since `serialize()`
 * leaves it out, but a URL inside it does, since Workers RPC sends it with the error.
 */
export function findUnreplayable(value: unknown): URL | Collection | undefined {
  return find(value, new Set(), false);
}

/** Why a value `findUnreplayable()` found is refused. */
export function unreplayableError(found: URL | Collection): Error {
  if (found instanceof URL) return new Error("Workers RPC can't carry a URL.");
  return refusal(String(found));
}

/**
 * Cap'n Web's encoding of a value, as every accepted capnweb version writes it. Refuses a Map,
 * Set or RegExp, and leaves one out of an error's fields.
 */
export function serialize(value: unknown): string {
  const text = serializeCapnweb(value);
  // Quotes inside a string are escaped, so this only matches the start of
  // an array: an encoded Map, Set or RegExp, or data that begins like one.
  if (!/\["(?:map|set|regexp)",/.test(text)) return text;
  const encoded: unknown = JSON.parse(text);
  refuseCollections(encoded);
  return JSON.stringify(encoded);
}

function find(value: unknown, seen: Set<object>, inError: boolean): URL | Collection | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (value instanceof URL) return value;
  const collection = value instanceof Map || value instanceof Set || value instanceof RegExp;
  if (collection && !inError) return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  let children: Iterable<unknown>;
  if (value instanceof Map) children = [...value.keys(), ...value.values()];
  else if (Array.isArray(value) || value instanceof Set) children = value;
  else children = Object.values(value);
  for (const child of children) {
    const found = find(child, seen, inError || value instanceof Error);
    if (found !== undefined) return found;
  }
  return undefined;
}

// Walks Cap'n Web's encoding, where an array of data is wrapped in another
// array and any other array is a tagged value.
function refuseCollections(encoded: unknown): void {
  if (typeof encoded !== "object" || encoded === null) return;
  if (!Array.isArray(encoded)) {
    for (const child of Object.values(encoded)) refuseCollections(child);
    return;
  }
  if (Array.isArray(encoded[0])) {
    for (const child of encoded[0]) refuseCollections(child);
    return;
  }
  const [tag] = encoded;
  if (tag === "map") throw refusal("[object Map]");
  if (tag === "set") throw refusal("[object Set]");
  if (tag === "regexp") throw refusal(`/${encoded[1]}/${encoded[2] ?? ""}`);
  // ["error", name, message, stack, fields]
  const fields: unknown = tag === "error" ? encoded[4] : undefined;
  if (typeof fields !== "object" || fields === null) return;
  for (const [key, child] of Object.entries(fields)) {
    try {
      refuseCollections(child);
    } catch {
      delete (fields as Record<string, unknown>)[key];
    }
  }
  if (Object.keys(fields).length === 0) encoded.length = 3;
}

function refusal(shown: string): Error {
  return new Error(`Cannot serialize value: ${shown}`);
}

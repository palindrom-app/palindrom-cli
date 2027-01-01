import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { decodeText } from "../safety/text.js";

/** What a music file says about itself. Read from its header: the sound is never read. */
export type MusicTags = {
  title: string | null;
  artist: string | null;
  composer: string | null;
  /** ID3 `TPUB` and similar: a record label as often as a music publisher, so it never fills the publisher column. */
  publisherOrLabel: string | null;
  isrc: string | null;
  iswc: string | null;
};

type RawTags = Partial<Record<keyof MusicTags, string>>;

/** Tags with a large cover picture stay under this; a bigger one is cut, and only its complete fields are read. */
const MAX_TAG_BYTES = 32 * 1024 * 1024;
const MAX_CHUNKS = 10_000;

type Source = { size: number; read: (offset: number, length: number) => Buffer };

/** Values written by software when nobody filled the field. */
const PLACEHOLDER = /^(?:unknown(?: \w+)?|inconnue?|untitled|sans titre|n\/?a|none|(?:audio ?)?(?:track|piste) ?\d*|[-_.?\s]*)$/i;

function clean(value: string | undefined): string | null {
  const text = value?.replace(/[\u0000-\u001f\u007f-\u009f\ufeff]+/g, " ").replace(/\s+/g, " ").trim() ?? "";
  // Longer than a cue sheet field: a name cut in the middle would be wrong, so it is left out.
  return !text || text.length > 200 || PLACEHOLDER.test(text) ? null : text;
}

function joinValues(text: string): string {
  return text.split("\0").map((part) => part.trim()).filter(Boolean).join(", ");
}

function decodeId3Text(encoding: number, bytes: Buffer): string {
  if (encoding === 0) return decodeText(bytes);
  if (encoding === 3) return bytes.toString("utf8");
  const bigEndian = encoding === 2 || (bytes[0] === 0xfe && bytes[1] === 0xff);
  // Every value may start with its own byte order mark.
  return new TextDecoder(bigEndian ? "utf-16be" : "utf-16le").decode(bytes).replace(/[\ufeff\ufffe]/g, "");
}

const synchsafe = (b: Buffer, at: number) => ((b[at]! & 0x7f) << 21) | ((b[at + 1]! & 0x7f) << 14) | ((b[at + 2]! & 0x7f) << 7) | (b[at + 3]! & 0x7f);

function removeUnsync(bytes: Buffer): Buffer {
  const out = Buffer.alloc(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    out[length++] = bytes[i]!;
    if (bytes[i] === 0xff && bytes[i + 1] === 0) i += 1;
  }
  return out.subarray(0, length);
}

const ID3_FIELDS: Record<string, keyof MusicTags> = {
  TIT2: "title", TT2: "title",
  TPE1: "artist", TP1: "artist",
  TCOM: "composer", TCM: "composer",
  TPUB: "publisherOrLabel", TPB: "publisherOrLabel",
  TSRC: "isrc", TRC: "isrc",
};

export function parseId3(tag: Buffer): RawTags {
  const tags: RawTags = {};
  if (tag.length < 10 || tag.toString("latin1", 0, 3) !== "ID3") return tags;
  const version = tag[3]!;
  if (version < 2 || version > 4) return tags;
  const flags = tag[5]!;
  let body = tag.subarray(10, 10 + synchsafe(tag, 6));
  if (flags & 0x80 && version < 4) body = removeUnsync(body);
  let at = 0;
  if (flags & 0x40) {
    if (version === 2 || body.length < 4) return tags;
    at = version === 3 ? body.readUInt32BE(0) + 4 : synchsafe(body, 0);
  }
  const header = version === 2 ? 6 : 10;
  while (at + header <= body.length && body[at] !== 0) {
    const id = body.toString("latin1", at, at + (version === 2 ? 3 : 4));
    const size = version === 2 ? body.readUIntBE(at + 3, 3) : version === 3 ? body.readUInt32BE(at + 4) : synchsafe(body, at + 4);
    const frameFlags = version === 2 ? 0 : body[at + 9]!;
    const end = at + header + size;
    if (end > body.length) break;
    let data = body.subarray(at + header, end);
    at = end;
    // Compressed or encrypted text is not read.
    if (frameFlags & (version === 3 ? 0xc0 : version === 4 ? 0x0c : 0)) continue;
    if (version === 4) {
      // Unsynchronisation wraps the whole frame body (including group ID and data length indicator), so undo it first.
      if (frameFlags & 0x02 || flags & 0x80) data = removeUnsync(data);
      if (frameFlags & 0x40) data = data.subarray(1);
      if (frameFlags & 0x01) data = data.subarray(4);
    } else if (version === 3 && frameFlags & 0x20) {
      data = data.subarray(1);
    }
    if (data.length < 2) continue;
    if (id === "TXXX" || id === "TXX") {
      const [name, ...values] = decodeId3Text(data[0]!, data.subarray(1)).split("\0");
      if (/^iswc$/i.test(name!.trim())) tags.iswc ??= joinValues(values.join("\0"));
      continue;
    }
    const field = ID3_FIELDS[id];
    if (field) tags[field] ??= joinValues(decodeId3Text(data[0]!, data.subarray(1)));
  }
  return tags;
}

function readId3At(file: Source, offset: number, available: number): RawTags {
  const header = file.read(offset, 10);
  if (header.length < 10) return {};
  return parseId3(file.read(offset, Math.min(10 + synchsafe(header, 6), available, MAX_TAG_BYTES)));
}

/** WAV, Broadcast WAV and RF64 (little endian), AIFF and AIFC (big endian). */
function readChunkedFile(file: Source, bigEndian: boolean): RawTags {
  const plain: RawTags = {};
  let id3: RawTags = {};
  let dataSize64: number | null = null;
  let at = 12;
  for (let n = 0; n < MAX_CHUNKS && at + 8 <= file.size; n += 1) {
    const header = file.read(at, 8);
    if (header.length < 8) break;
    const id = header.toString("latin1", 0, 4);
    let size = bigEndian ? header.readUInt32BE(4) : header.readUInt32LE(4);
    const start = at + 8;
    if (id === "ds64") {
      const ds64 = file.read(start, 16);
      if (ds64.length >= 16) dataSize64 = Number(ds64.readBigUInt64LE(8));
    }
    if (id === "data" && size === 0xffffffff && dataSize64 !== null) size = dataSize64;
    const body = () => file.read(start, Math.min(size, MAX_TAG_BYTES));
    if (/^id3 $/i.test(id)) {
      id3 = { ...readId3At(file, start, size), ...id3 };
    } else if (bigEndian && id === "NAME") {
      plain.title ??= decodeText(body());
    } else if (bigEndian && id === "AUTH") {
      plain.artist ??= decodeText(body());
    } else if (!bigEndian && id === "LIST" && file.read(start, 4).toString("latin1") === "INFO") {
      const list = body();
      // `ISRC` is not read here: in a LIST INFO chunk it means "source", not the recording code.
      for (let p = 4; p + 8 <= list.length; ) {
        const key = list.toString("latin1", p, p + 4);
        const length = list.readUInt32LE(p + 4);
        const text = decodeText(list.subarray(p + 8, p + 8 + length)).split("\0")[0]!;
        if (key === "INAM") plain.title ??= text;
        if (key === "IART") plain.artist ??= text;
        p += 8 + length + (length % 2);
      }
    }
    at = start + size + (size % 2);
  }
  return { ...plain, ...id3 };
}

const VORBIS_FIELDS: Record<string, keyof MusicTags> = {
  TITLE: "title", ARTIST: "artist", COMPOSER: "composer", PUBLISHER: "publisherOrLabel", LABEL: "publisherOrLabel",
  ORGANIZATION: "publisherOrLabel", ISRC: "isrc", ISWC: "iswc",
};

function readFlac(file: Source): RawTags {
  let at = 4;
  for (let n = 0; n < MAX_CHUNKS && at + 4 <= file.size; n += 1) {
    const header = file.read(at, 4);
    if (header.length < 4) break;
    const size = header.readUIntBE(1, 3);
    if ((header[0]! & 0x7f) === 4) {
      const found: Partial<Record<keyof MusicTags, string[]>> = {};
      const block = file.read(at + 4, size);
      let p = 4 + block.readUInt32LE(0);
      const count = block.readUInt32LE(p);
      p += 4;
      for (let i = 0; i < count && p + 4 <= block.length; i += 1) {
        const length = block.readUInt32LE(p);
        const text = block.toString("utf8", p + 4, p + 4 + length);
        p += 4 + length;
        const equals = text.indexOf("=");
        const field = VORBIS_FIELDS[text.slice(0, equals).toUpperCase()];
        if (equals > 0 && field) (found[field] ??= []).push(text.slice(equals + 1));
      }
      return Object.fromEntries(Object.entries(found).map(([field, values]) => [field, joinValues(values.join("\0"))]));
    }
    if (header[0]! & 0x80) break;
    at += 4 + size;
  }
  return {};
}

type Atom = { type: string; body: Buffer };

function atoms(buffer: Buffer): Atom[] {
  const out: Atom[] = [];
  for (let at = 0; at + 8 <= buffer.length; ) {
    let size = buffer.readUInt32BE(at);
    let headerSize = 8;
    if (size === 1) {
      if (at + 16 > buffer.length) break;
      size = Number(buffer.readBigUInt64BE(at + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = buffer.length - at;
    }
    if (size < headerSize || at + size > buffer.length) break;
    out.push({ type: buffer.toString("latin1", at + 4, at + 8), body: buffer.subarray(at + headerSize, at + size) });
    at += size;
  }
  return out;
}

const MP4_FIELDS: Record<string, keyof MusicTags> = { "©nam": "title", "©ART": "artist", "©wrt": "composer", "©pub": "publisherOrLabel" };

function readMp4(file: Source): RawTags {
  const tags: RawTags = {};
  let at = 0;
  for (let n = 0; n < MAX_CHUNKS && at + 8 <= file.size; n += 1) {
    const header = file.read(at, 16);
    if (header.length < 8) break;
    let size = header.readUInt32BE(0);
    let headerSize = 8;
    if (size === 1) {
      if (header.length < 16) break;
      size = Number(header.readBigUInt64BE(8));
      headerSize = 16;
    }
    if (size === 0) size = file.size - at;
    if (size < headerSize) break;
    if (header.toString("latin1", 4, 8) === "moov") {
      const child = (list: Atom[], type: string) => list.find((atom) => atom.type === type)?.body ?? Buffer.alloc(0);
      const moov = atoms(file.read(at + headerSize, Math.min(size - headerSize, MAX_TAG_BYTES)));
      const meta = child(atoms(child(moov, "udta")), "meta");
      for (const item of atoms(child(atoms(meta.subarray(4)), "ilst"))) {
        const parts = atoms(item.body);
        const value = parts
          .filter((p) => p.type === "data" && p.body.length >= 8)
          .map((p) => {
            const dataType = p.body.readUInt32BE(0);
            const payload = p.body.subarray(8);
            return dataType === 2 ? new TextDecoder("utf-16be").decode(payload) : payload.toString("utf8");
          })
          .join("\0");
        const name = item.type === "----" ? child(parts, "name").toString("utf8", 4).toLowerCase() : "";
        const field =
          MP4_FIELDS[item.type] ??
          (name === "isrc" || name === "iswc"
            ? name
            : name === "publisher" || name === "label"
              ? "publisherOrLabel"
              : undefined);
        if (field && value) tags[field] ??= joinValues(value);
      }
      return tags;
    }
    at += size;
  }
  return tags;
}

function readRaw(file: Source): RawTags {
  const head = file.read(0, 12);
  if (head.length < 12) return {};
  const magic = head.toString("latin1", 0, 4);
  const kind = head.toString("latin1", 8, 12);
  if ((magic === "RIFF" || magic === "RF64" || magic === "BW64") && kind === "WAVE") return readChunkedFile(file, false);
  if (magic === "FORM" && (kind === "AIFF" || kind === "AIFC")) return readChunkedFile(file, true);
  if (magic === "fLaC") return readFlac(file);
  if (magic.startsWith("ID3")) return readId3At(file, 0, file.size);
  if (head.toString("latin1", 4, 8) === "ftyp") return readMp4(file);
  return {};
}

/** Reads the tags of a WAV, AIFF, MP3, FLAC or M4A file. A damaged or unknown file gives no tags. */
export function readMusicTags(path: string): MusicTags {
  let raw: RawTags = {};
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const handle = fd;
    const { size } = fstatSync(handle);
    raw = readRaw({
      size,
      read(offset, length) {
        const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
        return buffer.subarray(0, readSync(handle, buffer, 0, buffer.length, offset));
      },
    });
  } catch {
    raw = {};
  } finally {
    if (fd !== null) closeSync(fd);
  }
  const isrc = clean(raw.isrc)?.toUpperCase().replace(/[^A-Z0-9]/g, "") ?? "";
  return {
    title: clean(raw.title),
    artist: clean(raw.artist),
    composer: clean(raw.composer),
    publisherOrLabel: clean(raw.publisherOrLabel),
    isrc: /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc) ? isrc : null,
    iswc: clean(raw.iswc),
  };
}

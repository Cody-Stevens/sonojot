// Word n-gram language model read from a (gzipped) ARPA file, scored the way
// KenLM's Model.BaseScore scores it. Direct port of
// rewrite/src-tauri/src/granite_ctc/lm.rs using compact typed-array hash tables.

const MAX_ORDER = 6;
const MAX_ARPA_BYTES = 512 * 1024 * 1024;

/** Open-addressed typed-array hash table for fixed-width n-grams (n >= 2). */
class NgramTable {
  readonly #n: number;
  readonly #mask: number;
  /** Stores `id + 1` for each word; 0 marks an empty slot. */
  readonly #words: Uint32Array;
  readonly #prob: Float32Array;
  readonly #backoff: Float32Array;
  #size = 0;

  constructor(n: number, expectedCount: number) {
    this.#n = n;
    let cap = 16;
    const minCap = Math.ceil(expectedCount / 0.65);
    while (cap < minCap) cap <<= 1;
    this.#mask = cap - 1;
    this.#words = new Uint32Array(cap * n);
    this.#prob = new Float32Array(cap);
    this.#backoff = new Float32Array(cap);
  }

  get size(): number {
    return this.#size;
  }

  #hash(ids: readonly number[], start: number, len: number): number {
    let h = 2_166_136_261;
    for (let i = 0; i < len; i++) {
      h ^= (ids[start + i]! + 1) >>> 0;
      h = Math.imul(h, 16_777_619);
    }
    h ^= h >>> 16;
    return h >>> 0;
  }

  insert(ids: readonly number[], prob: number, backoff: number): void {
    const n = this.#n;
    const mask = this.#mask;
    const words = this.#words;
    let slot = this.#hash(ids, 0, n) & mask;
    while (true) {
      const base = slot * n;
      if (words[base] === 0) {
        for (let i = 0; i < n; i++) words[base + i] = ids[i]! + 1;
        this.#prob[slot] = prob;
        this.#backoff[slot] = backoff;
        this.#size++;
        return;
      }
      let same = true;
      for (let i = 0; i < n; i++) {
        if (words[base + i] !== ids[i]! + 1) {
          same = false;
          break;
        }
      }
      if (same) {
        this.#prob[slot] = prob;
        this.#backoff[slot] = backoff;
        return;
      }
      slot = (slot + 1) & mask;
    }
  }

  /** Lookup `ids[start .. start + n]` (returns slot index or -1). */
  findSlice(ids: readonly number[], start: number): number {
    const n = this.#n;
    const mask = this.#mask;
    const words = this.#words;
    let slot = this.#hash(ids, start, n) & mask;
    while (true) {
      const base = slot * n;
      if (words[base] === 0) return -1;
      let same = true;
      for (let i = 0; i < n; i++) {
        if (words[base + i] !== ids[start + i]! + 1) {
          same = false;
          break;
        }
      }
      if (same) return slot;
      slot = (slot + 1) & mask;
    }
  }

  probAt(slot: number): number {
    return this.#prob[slot]!;
  }

  backoffAt(slot: number): number {
    return this.#backoff[slot]!;
  }
}

export type LmState = readonly number[];

export class GraniteLm {
  readonly order: number;
  readonly #vocab: Map<string, number>;
  readonly #unk: number;
  readonly #bos: number;
  readonly #uniProb: Float32Array;
  readonly #uniBackoff: Float32Array;
  /** `tables[n - 2]` holds n-grams for `n >= 2`. */
  readonly #tables: NgramTable[];
  readonly #scratch: number[];

  private constructor(
    order: number,
    vocab: Map<string, number>,
    unk: number,
    bos: number,
    uniProb: Float32Array,
    uniBackoff: Float32Array,
    tables: NgramTable[],
  ) {
    this.order = order;
    this.#vocab = vocab;
    this.#unk = unk;
    this.#bos = bos;
    this.#uniProb = uniProb;
    this.#uniBackoff = uniBackoff;
    this.#tables = tables;
    this.#scratch = new Array<number>(order).fill(0);
  }

  static async fromGzip(compressed: Uint8Array): Promise<GraniteLm> {
    const stream = new Blob([compressed as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_ARPA_BYTES) throw new Error("Granite language model is too large.");
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("too large")) throw error;
      throw new Error("Granite language model is not valid gzip ARPA text.");
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return GraniteLm.fromArpa(new TextDecoder("utf-8", { fatal: true }).decode(merged));
  }

  static fromArpa(text: string): GraniteLm {
    const fail = (what: string) => new Error(`Invalid Granite ARPA (${what}).`);
    let pos = 0;
    const len = text.length;
    const nextLine = (): string | null => {
      if (pos >= len) return null;
      const nl = text.indexOf("\n", pos);
      const end = nl === -1 ? len : nl;
      let line = text.slice(pos, end);
      pos = nl === -1 ? len : nl + 1;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      return line;
    };

    // Find \data\
    let line: string | null;
    let foundData = false;
    while ((line = nextLine()) !== null) {
      if (line.trim() === "\\data\\") {
        foundData = true;
        break;
      }
    }
    if (!foundData) throw fail("ARPA header");

    const counts: number[] = [];
    while ((line = nextLine()) !== null) {
      const trimmed = line.trim();
      if (!trimmed) {
        if (!counts.length) continue;
        break;
      }
      if (!trimmed.startsWith("ngram ")) throw fail("ARPA counts");
      const eq = trimmed.indexOf("=");
      if (eq < 0) throw fail("ARPA counts");
      const order = Number(trimmed.slice(6, eq).trim());
      const count = Number(trimmed.slice(eq + 1).trim());
      if (!Number.isInteger(order) || !Number.isInteger(count) || order !== counts.length + 1 || count <= 0 || count > 50_000_000) {
        throw fail("ARPA counts");
      }
      counts.push(count);
    }
    const order = counts.length;
    if (order < 1 || order > MAX_ORDER) throw fail("ARPA order");

    const vocab = new Map<string, number>();
    let uniProb = new Float32Array(counts[0]! + 1);
    let uniBackoff = new Float32Array(counts[0]! + 1);
    let uniCount = 0;
    const tables: NgramTable[] = [];
    for (let n = 2; n <= order; n++) tables.push(new NgramTable(n, counts[n - 1]!));

    let section = 0;
    const ids = new Array<number>(order).fill(0);

    while ((line = nextLine()) !== null) {
      const trimmedEnd = line.trimEnd();
      if (!trimmedEnd) continue;
      if (trimmedEnd.startsWith("\\")) {
        if (trimmedEnd === "\\end\\") break;
        const m = /^\\(\d+)-grams:$/.exec(trimmedEnd);
        if (!m) throw fail("ARPA section");
        const n = Number(m[1]!);
        if (n !== section + 1 || n > order) throw fail("ARPA section order");
        if (section === 1) {
          if (uniCount !== counts[0]) throw fail("ARPA unigram count");
        } else if (section > 1 && tables[section - 2]!.size !== counts[section - 1]) {
          throw fail("ARPA n-gram count");
        }
        section = n;
        continue;
      }
      if (section === 0) throw fail("ARPA entry outside a section");
      const tab1 = trimmedEnd.indexOf("\t");
      if (tab1 < 0) throw fail("ARPA fields");
      const prob = Math.fround(Number(trimmedEnd.slice(0, tab1).trim()));
      const tab2 = trimmedEnd.indexOf("\t", tab1 + 1);
      const wordsPart = tab2 < 0 ? trimmedEnd.slice(tab1 + 1) : trimmedEnd.slice(tab1 + 1, tab2);
      const backoff = tab2 < 0 ? 0 : Math.fround(Number(trimmedEnd.slice(tab2 + 1).trim()));
      if (!Number.isFinite(prob) || !Number.isFinite(backoff)) throw fail("ARPA weight");

      if (section === 1) {
        const word = wordsPart.trim();
        if (!word || word.includes(" ") || vocab.has(word)) throw fail("ARPA unigram");
        const id = uniCount++;
        vocab.set(word, id);
        uniProb[id] = prob;
        uniBackoff[id] = backoff;
        continue;
      }

      let partCount = 0;
      let start = 0;
      while (true) {
        const sp = wordsPart.indexOf(" ", start);
        const w = sp < 0 ? wordsPart.slice(start) : wordsPart.slice(start, sp);
        const id = vocab.get(w);
        if (id === undefined) throw fail("ARPA n-gram word missing from unigrams");
        if (partCount >= section) throw fail("ARPA n-gram length");
        ids[partCount++] = id;
        if (sp < 0) break;
        start = sp + 1;
      }
      if (partCount !== section) throw fail("ARPA n-gram length");
      tables[section - 2]!.insert(ids, prob, backoff);
    }

    if (section !== order) throw fail("ARPA is truncated");
    if (order === 1 ? uniCount !== counts[0] : tables[order - 2]!.size !== counts[order - 1]) {
      throw fail("ARPA is truncated");
    }

    const bos = vocab.get("<s>");
    if (bos === undefined) throw fail("ARPA lacks <s>");
    if (!vocab.has("</s>")) throw fail("ARPA lacks </s>");
    let unk = vocab.get("<unk>");
    if (unk === undefined) {
      unk = uniCount++;
      vocab.set("<unk>", unk);
      uniProb[unk] = -100.0;
      uniBackoff[unk] = 0.0;
    } else {
      uniProb = uniProb.subarray(0, uniCount);
      uniBackoff = uniBackoff.subarray(0, uniCount);
    }
    return new GraniteLm(order, vocab, unk, bos, uniProb, uniBackoff, tables);
  }

  begin(): LmState {
    return this.order > 1 ? [this.#bos] : [];
  }

  score(state: LmState, word: string): { state: LmState; log10: number } {
    const id = this.#vocab.get(word) ?? this.#unk;
    let prob = this.#uniProb[id] ?? -100.0;
    let matched = 1;
    const ctxLen = state.length;
    const scratch = this.#scratch;

    while (matched <= ctxLen && matched < this.order) {
      const n = matched + 1;
      const offset = ctxLen - matched;
      for (let i = 0; i < matched; i++) scratch[i] = state[offset + i]!;
      scratch[matched] = id;
      const table = this.#tables[n - 2]!;
      const slot = table.findSlice(scratch, 0);
      if (slot >= 0) {
        prob = table.probAt(slot);
        matched = n;
      } else {
        break;
      }
    }

    for (let length = matched; length <= ctxLen; length++) {
      if (length === 0 || length >= this.order) continue;
      const offset = ctxLen - length;
      if (length === 1) {
        prob = Math.fround(prob + this.#uniBackoff[state[offset]!]!);
      } else {
        const table = this.#tables[length - 2]!;
        const slot = table.findSlice(state, offset);
        if (slot >= 0) prob = Math.fround(prob + table.backoffAt(slot));
      }
    }

    const keep = Math.min(this.order - 1, MAX_ORDER - 1);
    const next: number[] = [];
    if (keep > 0) {
      const carried = Math.min(ctxLen, keep - 1);
      for (let i = ctxLen - carried; i < ctxLen; i++) next.push(state[i]!);
      next.push(id);
    }
    return { state: next, log10: prob };
  }
}

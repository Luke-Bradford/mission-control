/**
 * A small TOML reader for the commit tool's check of `pyproject.toml` and `uv.lock`. It reads the
 * whole of TOML 1.0 except dates (kept as their text) and throws on anything it does not
 * understand, so a file it cannot read is refused rather than let through.
 */
type Table = Record<string, unknown>;

const BARE = /[A-Za-z0-9_-]/;
const NUMBER =
  /^[+-]?(?:inf|nan|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)$/;
const ESCAPES: Record<string, string> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

class Reader {
  at = 0;
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  fail(why: string): never {
    throw new Error(`TOML: ${why} at ${this.at}`);
  }
  peek(n = 0): string {
    return this.text[this.at + n] ?? "";
  }
  startsWith(s: string): boolean {
    return this.text.startsWith(s, this.at);
  }
  blanks(): void {
    while (this.peek() === " " || this.peek() === "\t") this.at++;
  }
  /** Spaces, comments and newlines, for between lines and inside arrays. */
  space(): void {
    for (;;) {
      this.blanks();
      if (this.peek() === "#") {
        while (this.at < this.text.length && this.peek() !== "\n") this.at++;
      } else if (this.peek() === "\n" || this.peek() === "\r") this.at++;
      else return;
    }
  }
  endOfLine(): void {
    this.blanks();
    if (this.peek() === "#") while (this.at < this.text.length && this.peek() !== "\n") this.at++;
    if (this.at < this.text.length && this.peek() !== "\n" && this.peek() !== "\r") {
      this.fail("unexpected text after a value");
    }
  }

  key(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.blanks();
      const c = this.peek();
      if (c === '"') parts.push(this.basicString());
      else if (c === "'") parts.push(this.literalString());
      else {
        const from = this.at;
        while (BARE.test(this.peek() || " ")) this.at++;
        if (this.at === from) this.fail("expected a key");
        parts.push(this.text.slice(from, this.at));
      }
      this.blanks();
      if (this.peek() !== ".") return parts;
      this.at++;
    }
  }

  literalString(): string {
    if (this.startsWith("'''")) {
      this.at += 3;
      if (this.peek() === "\r" && this.peek(1) === "\n") this.at++;
      if (this.peek() === "\n") this.at++;
      const end = this.text.indexOf("'''", this.at);
      if (end < 0) this.fail("unclosed string");
      let stop = end;
      while (this.text[stop + 3] === "'" && stop - end < 2) stop++;
      const s = this.text.slice(this.at, stop);
      this.at = stop + 3;
      return s;
    }
    this.at++;
    const from = this.at;
    while (this.peek() !== "'") {
      if (this.at >= this.text.length || this.peek() === "\n") this.fail("unclosed string");
      this.at++;
    }
    const s = this.text.slice(from, this.at);
    this.at++;
    return s;
  }

  basicString(): string {
    const multi = this.startsWith('"""');
    this.at += multi ? 3 : 1;
    if (multi) {
      if (this.peek() === "\r" && this.peek(1) === "\n") this.at++;
      if (this.peek() === "\n") this.at++;
    }
    let out = "";
    for (;;) {
      if (this.at >= this.text.length) this.fail("unclosed string");
      const c = this.peek();
      if (multi && this.startsWith('"""')) {
        let extra = 0;
        while (this.peek(3 + extra) === '"' && extra < 2) extra++;
        out += '"'.repeat(extra);
        this.at += 3 + extra;
        return out;
      }
      if (!multi && c === '"') {
        this.at++;
        return out;
      }
      if (!multi && c === "\n") this.fail("unclosed string");
      if (c !== "\\") {
        out += c;
        this.at++;
        continue;
      }
      const e = this.peek(1);
      this.at += 2;
      if (e in ESCAPES) out += ESCAPES[e];
      else if (e === "u" || e === "U") {
        const n = e === "u" ? 4 : 8;
        const hex = this.text.slice(this.at, this.at + n);
        if (!new RegExp(`^[0-9A-Fa-f]{${n}}$`).test(hex)) this.fail("bad escape");
        try {
          out += String.fromCodePoint(Number.parseInt(hex, 16));
        } catch {
          this.fail("bad escape");
        }
        this.at += n;
      } else if (multi && (e === "\n" || e === " " || e === "\t" || e === "\r")) {
        this.at -= 1;
        while (/[ \t\r\n]/.test(this.peek())) this.at++;
      } else this.fail("bad escape");
    }
  }

  value(): unknown {
    const c = this.peek();
    if (c === '"') return this.basicString();
    if (c === "'") return this.literalString();
    if (c === "[") return this.array();
    if (c === "{") return this.inlineTable();
    const from = this.at;
    while (this.at < this.text.length && !/[\s,\]}#]/.test(this.peek())) this.at++;
    // a date-time holds one space between its date and time
    if (
      /^\d{4}-\d\d-\d\d$/.test(this.text.slice(from, this.at)) &&
      /^ \d\d:/.test(this.text.slice(this.at, this.at + 4))
    ) {
      this.at++;
      while (this.at < this.text.length && !/[\s,\]}#]/.test(this.peek())) this.at++;
    }
    const word = this.text.slice(from, this.at);
    if (word === "true") return true;
    if (word === "false") return false;
    if (
      /^\d{4}-\d\d-\d\d(?:[Tt ]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)?)?$/.test(word) ||
      /^\d\d:\d\d:\d\d(?:\.\d+)?$/.test(word)
    ) {
      return word;
    }
    if (!NUMBER.test(word)) this.fail("expected a value");
    const n = Number(word.replace(/_/g, ""));
    return Number.isNaN(n) && !/nan/.test(word) ? this.fail("bad number") : n;
  }

  array(): unknown[] {
    this.at++;
    const items: unknown[] = [];
    for (;;) {
      this.space();
      if (this.peek() === "]") {
        this.at++;
        return items;
      }
      items.push(this.value());
      this.space();
      if (this.peek() === ",") this.at++;
      else if (this.peek() !== "]") this.fail("expected , or ]");
    }
  }

  inlineTable(): Table {
    this.at++;
    const t = newTable();
    this.blanks();
    if (this.peek() === "}") {
      this.at++;
      return t;
    }
    for (;;) {
      this.blanks();
      const k = this.key();
      this.blanks();
      if (this.peek() !== "=") this.fail("expected =");
      this.at++;
      this.blanks();
      setPath(t, k, this.value(), this);
      this.blanks();
      if (this.peek() === ",") this.at++;
      else if (this.peek() === "}") {
        this.at++;
        return t;
      } else this.fail("expected , or }");
    }
  }
}

const newTable = (): Table => Object.create(null) as Table;

function setPath(t: Table, key: readonly string[], value: unknown, r: Reader): void {
  let at = t;
  for (const part of key.slice(0, -1)) {
    const next = at[part];
    if (next === undefined) {
      const made = newTable();
      at[part] = made;
      at = made;
    } else if (isTable(next)) at = next;
    else r.fail(`${part} is not a table`);
  }
  const last = key[key.length - 1] as string;
  if (last in at) r.fail(`${last} is set twice`);
  at[last] = value;
}

const isTable = (v: unknown): v is Table =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses TOML into plain objects, arrays, strings, numbers and booleans. Throws on bad TOML. */
export function parseToml(text: string): Record<string, unknown> {
  const r = new Reader(text);
  const root = newTable();
  let current = root;
  for (;;) {
    r.space();
    if (r.at >= text.length) return root;
    if (r.startsWith("[[")) {
      r.at += 2;
      const key = r.key();
      r.blanks();
      if (!r.startsWith("]]")) r.fail("expected ]]");
      r.at += 2;
      let parent = root;
      for (const part of key.slice(0, -1)) parent = descend(parent, part, r);
      const last = key[key.length - 1] as string;
      const found = parent[last] ?? [];
      if (!Array.isArray(found)) return r.fail(`${last} is not an array of tables`);
      const list: unknown[] = found;
      current = newTable();
      list.push(current);
      parent[last] = list;
    } else if (r.peek() === "[") {
      r.at++;
      const key = r.key();
      r.blanks();
      if (r.peek() !== "]") r.fail("expected ]");
      r.at++;
      let at = root;
      for (const part of key) at = descend(at, part, r);
      current = at;
    } else {
      const key = r.key();
      r.blanks();
      if (r.peek() !== "=") r.fail("expected =");
      r.at++;
      r.blanks();
      setPath(current, key, r.value(), r);
    }
    r.endOfLine();
  }
}

/** The table at `part` in `at`: the last one of an array of tables, or a new one. */
function descend(at: Table, part: string, r: Reader): Table {
  const next = at[part];
  if (next === undefined) {
    const made = newTable();
    at[part] = made;
    return made;
  }
  if (Array.isArray(next)) {
    const last = next[next.length - 1];
    if (isTable(last)) return last;
  } else if (isTable(next)) return next;
  return r.fail(`${part} is not a table`);
}

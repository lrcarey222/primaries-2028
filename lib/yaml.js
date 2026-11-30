/* ============================================================================
   YAML — a minimal writer.
   ----------------------------------------------------------------------------
   Pure, and in lib/ rather than in the draft room for one reason: it can be
   round-tripped against js-yaml in the test suite. The first version of this
   lived in the browser and was checked by reading the output, which is how it
   shipped a file that looked plausible and did not parse.

   Only writes the shapes league/ files use: nested mappings, sequences of
   mappings, and scalars. It is not a general YAML emitter and does not try to be.
   ============================================================================ */

/* ---------------------------------------------------------------------------
   A small YAML writer. The browser has no js-yaml, and this output has exactly
   one shape, which config/schema then validates on the way back in.

   The subtlety is objects inside a list. YAML wants

     picks:
       - overall: 2
         round: 1

   with `round` aligned to `overall`, NOT indented past it. The first draft of
   this function indented the tail keys one level further, which produced a file
   that looked plausible and did not parse. Hence: render the item one level in,
   then swap that leading indent for "- " on the FIRST line only. The two are the
   same width, so everything below lines up by construction.
   --------------------------------------------------------------------------- */
export const NL = String.fromCharCode(10); // literal-ok: newline code point
const PAD = (n) => "  ".repeat(n);
const isScalar = (v) => v === null || v === undefined || typeof v !== "object";

/* Words a YAML parser reads as something other than a string. A bare `yes` comes
   back as boolean true, and a bare `null` as null — so a manager called "No" would
   silently become `false`. Matched case-insensitively because YAML accepts Yes,
   YES and yes alike. */
const RESERVED = new Set([
  "y", "n", "yes", "no", "true", "false", "on", "off", "null", "nan", "~", "",
]);

export function yamlScalar(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = String(v);

  // Bare only if it is a plain identifier, is not a reserved word, and cannot be
  // read as a number. Anything else is quoted — quoting is always safe, and being
  // wrong in this direction only costs a pair of quotes.
  const identifier = /^[A-Za-z_][A-Za-z0-9_./@-]*$/.test(s);
  const reserved = RESERVED.has(s.toLowerCase());
  const numeric = s.trim() !== "" && Number.isFinite(Number(s));
  return identifier && !reserved && !numeric ? s : JSON.stringify(s);
}

export function yamlBlock(v, indent) {
  const pad = PAD(indent);
  if (Array.isArray(v)) {
    if (v.length === 0) return `${pad}[]`;
    return v
      .map((item) => {
        if (isScalar(item)) return `${pad}- ${yamlScalar(item)}`;
        const inner = yamlBlock(item, indent + 1);
        return `${pad}- ${inner.slice(PAD(indent + 1).length)}`;
      })
      .join(NL);
  }
  const entries = Object.entries(v);
  if (entries.length === 0) return `${pad}{}`;
  return entries
    .map(([k, val]) => {
      if (isScalar(val)) return `${pad}${k}: ${yamlScalar(val)}`;
      if (Array.isArray(val) && val.length === 0) return `${pad}${k}: []`;
      if (!Array.isArray(val) && Object.keys(val).length === 0) return `${pad}${k}: {}`;
      return `${pad}${k}:${NL}${yamlBlock(val, indent + 1)}`;
    })
    .join(NL);
}

export function toYaml(value) {
  return `${yamlBlock(value, 0)}${NL}`;
}


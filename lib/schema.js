/* ============================================================================
   SCHEMA — a small declarative validator.
   ----------------------------------------------------------------------------
   Pure. No IO, no dependencies. `scripts/00_validate_config.mjs` reads the YAML
   and hands the parsed object here.

   Why hand-rolled rather than a JSON Schema library: the configs are ours and
   simple, the error messages need to name the config key a human has to go and
   fix, and the browser bundle must stay dependency-free. A validator that says
   "config/league.yml: roster.slots[6].draft_time_probability.max must be between
   0 and 1, got 20" is worth more here than spec compliance.

   Every check returns ALL errors rather than throwing on the first, because
   fixing a config one error per run is miserable.
   ============================================================================ */

const ok = () => [];
const err = (path, message, got) => [{ path, message, got }];

const typeName = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

function joinPath(path, key) {
  // An index keeps its brackets even at the root, so a top-level array reports
  // `[1]` rather than a bare `1` that reads like a key called "1".
  if (typeof key === "number") return `${path}[${key}]`;
  return path === "" ? String(key) : `${path}.${key}`;
}

/* --------------------------------------------------------------------------
   Combinators. Each returns a node: { validate(value, path) -> errors[] }
   -------------------------------------------------------------------------- */

export const S = {
  any: () => ({ validate: () => ok() }),

  string: ({ pattern, oneOf, minLength } = {}) => ({
    validate(v, path) {
      if (typeof v !== "string") return err(path, `must be a string, got ${typeName(v)}`, v);
      if (minLength !== undefined && v.length < minLength)
        return err(path, `must be at least ${minLength} characters`, v);
      if (pattern && !pattern.test(v)) return err(path, `must match ${pattern}`, v);
      if (oneOf && !oneOf.includes(v)) return err(path, `must be one of: ${oneOf.join(", ")}`, v);
      return ok();
    },
  }),

  number: ({ min, max, integer } = {}) => ({
    validate(v, path) {
      if (typeof v !== "number" || Number.isNaN(v))
        return err(path, `must be a number, got ${typeName(v)}`, v);
      if (integer && !Number.isInteger(v)) return err(path, "must be an integer", v);
      if (min !== undefined && v < min) return err(path, `must be >= ${min}`, v);
      if (max !== undefined && v > max) return err(path, `must be <= ${max}`, v);
      return ok();
    },
  }),

  /* A probability. Its own type because getting this wrong — a percentage where a
     proportion belongs — is the single most likely config error in this project,
     and it would silently multiply every score by a hundred. */
  probability: () => ({
    validate(v, path) {
      if (typeof v !== "number" || Number.isNaN(v))
        return err(path, `must be a probability, got ${typeName(v)}`, v);
      if (v < 0 || v > 1)
        return err(
          path,
          "must be a proportion between 0 and 1, not a percentage. " +
            "A value above 1 here would scale every score it touches by a hundred",
          v,
        );
      return ok();
    },
  }),

  boolean: () => ({
    validate(v, path) {
      return typeof v === "boolean" ? ok() : err(path, `must be true or false, got ${typeName(v)}`, v);
    },
  }),

  /* ISO date or datetime, no timezone suffix — the league runs in one timezone,
     declared once in calendar.timezone, and a stray Z would silently shift every
     scoring window by hours. */
  date: ({ withTime = false } = {}) => ({
    validate(v, path) {
      if (v instanceof Date) {
        // js-yaml turns a bare YYYY-MM-DD into a Date at UTC midnight. Any other
        // Date came from a timestamp with seconds and possibly an offset, which
        // js-yaml has already applied, so the ET wall-clock reading is gone.
        // YYYY-MM-DDTHH:MM (no seconds) stays a string and is checked below.
        const midnight = v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0 && v.getUTCMilliseconds() === 0;
        if (withTime || !midnight)
          return err(path, (withTime ? "must be YYYY-MM-DDTHH:MM" : "must be YYYY-MM-DD") +
            " in league (ET) civil time, with no seconds and no timezone offset (js-yaml reads seconds or an offset as an instant)",
          Number.isNaN(v.getTime()) ? String(v) : v.toISOString());
        return ok();
      }
      if (typeof v !== "string") return err(path, `must be a date string, got ${typeName(v)}`, v);
      const re = withTime
        ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
        : /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;
      if (!re.test(v))
        return err(path, withTime ? "must be YYYY-MM-DDTHH:MM" : "must be YYYY-MM-DD", v);
      return ok();
    },
  }),

  enum: (values) => ({
    validate(v, path) {
      return values.includes(v) ? ok() : err(path, `must be one of: ${values.join(", ")}`, v);
    },
  }),

  array: (item, { min, max, unique } = {}) => ({
    validate(v, path) {
      if (!Array.isArray(v)) return err(path, `must be an array, got ${typeName(v)}`, v);
      const errors = [];
      if (min !== undefined && v.length < min) errors.push(...err(path, `must have at least ${min} entries`, v.length));
      if (max !== undefined && v.length > max) errors.push(...err(path, `must have at most ${max} entries`, v.length));
      if (unique) {
        const seen = new Set();
        const dupes = new Set();
        for (const x of v) {
          const k = typeof x === "object" ? JSON.stringify(x) : String(x);
          if (seen.has(k)) dupes.add(k);
          seen.add(k);
        }
        if (dupes.size) errors.push(...err(path, `entries must be unique, repeated: ${[...dupes].join(", ")}`, v));
      }
      v.forEach((x, i) => errors.push(...item.validate(x, joinPath(path, i))));
      return errors;
    },
  }),

  /* A fixed set of known keys. Unknown keys are an ERROR, not a warning: a typo in
     a config key would otherwise mean a rule silently does not apply. */
  object: (shape, { optional = [], allowUnknown = false } = {}) => ({
    validate(v, path) {
      if (v === null || typeof v !== "object" || Array.isArray(v))
        return err(path, `must be a mapping, got ${typeName(v)}`, v);
      const errors = [];
      for (const [key, node] of Object.entries(shape)) {
        const present = Object.prototype.hasOwnProperty.call(v, key);
        if (!present) {
          if (!optional.includes(key)) errors.push(...err(joinPath(path, key), "is required"));
          continue;
        }
        errors.push(...node.validate(v[key], joinPath(path, key)));
      }
      if (!allowUnknown) {
        for (const key of Object.keys(v)) {
          if (!Object.prototype.hasOwnProperty.call(shape, key))
            errors.push(
              ...err(joinPath(path, key), `is not a recognised key (did you mean one of: ${Object.keys(shape).join(", ")}?)`),
            );
        }
      }
      return errors;
    },
  }),

  /* Open-ended mapping: arbitrary keys, uniform value shape. Used for the source
     registry and the calibration targets, where the keys are the ids. */
  record: (value, { keyPattern } = {}) => ({
    validate(v, path) {
      if (v === null || typeof v !== "object" || Array.isArray(v))
        return err(path, `must be a mapping, got ${typeName(v)}`, v);
      const errors = [];
      for (const [key, val] of Object.entries(v)) {
        if (keyPattern && !keyPattern.test(key))
          errors.push(...err(joinPath(path, key), `key must match ${keyPattern}`));
        errors.push(...value.validate(val, joinPath(path, key)));
      }
      return errors;
    },
  }),

  /* Explicitly nullable. Distinct from optional: the key MUST be present, and null
     is a meaningful "deliberately not set yet" rather than "forgotten". */
  nullable: (node) => ({
    validate(v, path) {
      return v === null ? ok() : node.validate(v, path);
    },
  }),

  oneOf: (nodes) => ({
    validate(v, path) {
      const all = nodes.map((n) => n.validate(v, path));
      if (all.some((e) => e.length === 0)) return ok();
      return err(path, `did not match any allowed shape: ${all.flat().map((e) => e.message).join(" / ")}`, v);
    },
  }),

  /* An arbitrary predicate with a human message. The escape hatch for cross-field
     rules that do not decompose — used sparingly, and always with a message that
     says what to do about it. */
  check: (predicate, message) => ({
    validate(v, path) {
      return predicate(v) ? ok() : err(path, message, v);
    },
  }),

  /* Run several nodes against the same value and collect every error. */
  all: (nodes) => ({
    validate(v, path) {
      return nodes.flatMap((n) => n.validate(v, path));
    },
  }),
};

/* --------------------------------------------------------------------------
   Entry point
   -------------------------------------------------------------------------- */

export function validate(schema, value, { label = "" } = {}) {
  const errors = schema.validate(value, "");
  return { ok: errors.length === 0, errors, label };
}

export function formatErrors(result) {
  if (result.ok) return "";
  const head = result.label ? `${result.label}: ` : "";
  return result.errors
    .map((e) => {
      const where = e.path === "" ? "(root)" : e.path;
      const got = e.got === undefined ? "" : ` (got: ${JSON.stringify(e.got)})`;
      return `  ${head}${where} ${e.message}${got}`;
    })
    .join("\n");
}

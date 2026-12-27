// Validates the small JSON Schema subset our event schemas use: type (object,
// string, integer, number, boolean), required, properties, additionalProperties
// false, enum, minimum, minLength, format uuid / date-time. Returns error strings.
// (Not ajv: one dependency less, and this subset is all the contracts need.)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function check(s, v, path, errors) {
  const at = path || "(root)";
  if (s.type === "object") {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return errors.push(`${at}: must be an object`);
    for (const k of s.required || []) if (v[k] === undefined) errors.push(`${path ? path + "." : ""}${k}: required`);
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      const sub = (s.properties || {})[k];
      if (sub) check(sub, val, path ? `${path}.${k}` : k, errors);
      else if (s.additionalProperties === false) errors.push(`${path ? path + "." : ""}${k}: unknown field`);
    }
    return;
  }
  if (s.type === "integer" && !Number.isInteger(v)) return errors.push(`${at}: must be an integer`);
  if (s.type === "number" && typeof v !== "number") return errors.push(`${at}: must be a number`);
  if (s.type === "string" && typeof v !== "string") return errors.push(`${at}: must be a string`);
  if (s.type === "boolean" && typeof v !== "boolean") return errors.push(`${at}: must be a boolean`);
  if (s.enum && !s.enum.includes(v)) return errors.push(`${at}: must be one of ${s.enum.join(", ")}`);
  if (s.minimum !== undefined && v < s.minimum) errors.push(`${at}: must be >= ${s.minimum}`);
  if (s.minLength !== undefined && v.length < s.minLength) errors.push(`${at}: must not be empty`);
  if (s.format === "uuid" && !UUID.test(v)) errors.push(`${at}: must be a uuid`);
  if (s.format === "date-time" && Number.isNaN(Date.parse(v))) errors.push(`${at}: must be an ISO-8601 date-time`);
}

function validate(schema, value) {
  const errors = [];
  check(schema, value, "", errors);
  return errors;
}

module.exports = { validate };

// ===================================================
// FILE: /mes_swagger/services/operationRegistry.js
// Reads the Swagger file and builds the list of MES
// operations the server exposes, with their schemas.
// ===================================================

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SWAGGER_PATH = path.join(__dirname, "..", "swagger", "MESSwaggerV3-3.json");

// These operations run whatever stored procedure the request names.
// Even their GET form can change data, so they count as writes and are
// hidden unless config.allowStoredProcedures is true.
const STORED_PROCEDURE_TAGS = new Set(["V3_DirectAccess", "V3_MiddlewareAccess"]);

// Swagger summaries come with XML-doc tags like <para>
export function cleanText(text) {
  return String(text).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function toSet(list) {
  return Array.isArray(list) && list.length ? new Set(list) : null;
}

// -----------------------------------------
// Swagger schema → JSON Schema
// -----------------------------------------
function createSchemaConverter(definitions) {
  // Each definition is converted once and reused
  const cache = new Map();

  function primitive(type, format) {
    switch (type) {
      case "integer":
        return { type: "integer" };
      case "number":
        return { type: "number" };
      case "boolean":
        return { type: "boolean" };
      default: {
        const schema = { type: "string" };
        if (format === "date-time") schema.format = "date-time";
        return schema;
      }
    }
  }

  function fromRef(ref, stack) {
    const name = ref.replace("#/definitions/", "");
    const definition = definitions?.[name];

    if (!definition) return { type: "object" };
    if (cache.has(name)) return cache.get(name);
    // A definition that contains itself stops here instead of recursing forever
    if (stack.has(name)) return { type: "object" };

    stack.add(name);
    const properties = {};
    for (const [key, value] of Object.entries(definition.properties || {})) {
      // Copied so the description does not leak into a cached schema
      const schema = { ...convert(value, stack) };
      if (value.description) schema.description = cleanText(value.description);
      properties[key] = schema;
    }
    stack.delete(name);

    const schema = { type: "object", properties };
    cache.set(name, schema);
    return schema;
  }

  // Works for a Swagger schema, a property and a query/header parameter
  function convert(node, stack = new Set()) {
    if (!node) return {};
    if (node.$ref) return fromRef(node.$ref, stack);
    if (node.type === "array") {
      return { type: "array", items: convert(node.items, stack) };
    }
    if (node.type === "object") return { type: "object" };
    if (!node.type) return {};
    return primitive(node.type, node.format);
  }

  return convert;
}

function buildInputSchema(parameters, convert) {
  const properties = {};
  const required = [];

  for (const param of parameters) {
    // The body parameter is always passed as "body", whatever Swagger calls it
    const key = param.in === "body" ? "body" : param.name;
    const schema = { ...convert(param.in === "body" ? param.schema : param) };

    if (param.description) schema.description = cleanText(param.description);
    properties[key] = schema;
    if (param.required) required.push(key);
  }

  const schema = { type: "object", properties };
  if (required.length) schema.required = required;
  return schema;
}

// -----------------------------------------
// Build the operation registry
// -----------------------------------------
// Returns:
//   operations: name → operation the server exposes
//   hidden:     name → why the operation is not exposed
export function loadOperations(config = {}) {
  const swagger = JSON.parse(fs.readFileSync(SWAGGER_PATH, "utf-8"));
  const convert = createSchemaConverter(swagger.definitions);

  const readOnly = config.readOnly === true;
  const allowStoredProcedures = config.allowStoredProcedures === true;
  const includeTags = toSet(config.includeTags);
  const includeTools = toSet(config.includeTools);
  const excludeTools = toSet(config.excludeTools);

  // Null prototype: names like "constructor" must not resolve to Object.prototype
  const operations = Object.create(null);
  const hidden = Object.create(null);

  for (const [apiPath, methods] of Object.entries(swagger.paths)) {
    // The 1 360 per-object MiddlewareAccess routes are never exposed
    if (apiPath.includes("/MiddlewareAccess/")) continue;

    for (const [httpMethod, operation] of Object.entries(methods)) {
      const name = operation.operationId || `${httpMethod}_${apiPath}`;
      const method = httpMethod.toUpperCase();
      const tags = operation.tags || [];
      const description = cleanText(operation.summary || name);
      const storedProcedure = tags.some((tag) => STORED_PROCEDURE_TAGS.has(tag));
      const deprecated = /\bdo not use\b/i.test(description);
      const access = method === "GET" && !storedProcedure ? "read" : "write";

      let reason = null;
      if (storedProcedure && !allowStoredProcedures) {
        reason = "it runs any stored procedure. Set allowStoredProcedures: true in config.json to enable it";
      } else if (deprecated && !includeTools?.has(name)) {
        reason = "the MES documentation says not to use it. Add it to includeTools in config.json to enable it";
      } else if (readOnly && access === "write") {
        reason = "it changes data and config.json has readOnly: true";
      } else if (includeTags && !tags.some((tag) => includeTags.has(tag))) {
        reason = "its tag is not in includeTags in config.json";
      } else if (includeTools && !includeTools.has(name)) {
        reason = "it is not in includeTools in config.json";
      } else if (excludeTools?.has(name)) {
        reason = "it is in excludeTools in config.json";
      }

      if (reason) {
        hidden[name] = reason;
        continue;
      }

      const parameters = operation.parameters || [];
      let inputSchema = null;

      operations[name] = {
        name,
        method,
        path: apiPath,
        description,
        tags,
        parameters,
        access,
        // Built on first use, not at startup
        get inputSchema() {
          return (inputSchema ??= buildInputSchema(parameters, convert));
        }
      };
    }
  }

  return { operations, hidden };
}

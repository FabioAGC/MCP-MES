// =========================================
// FILE: /mes_swagger/server.js
// =========================================

import readline from "readline";

import { executeSwaggerTool, config } from "./services/swaggerExecutor.js";
import { loadOperations } from "./services/operationRegistry.js";
import { createOperationSearch } from "./services/operationSearch.js";

// -----------------------------------------
// Options (all optional, set in config/config.json)
// -----------------------------------------
// "dynamic": search and describe tools, plus one tool to read and one to write (default)
// "full":    one tool per Swagger operation
const TOOL_MODE = config.toolMode === "full" ? "full" : "dynamic";
// Longest tool response sent back to the model, in characters
const MAX_RESPONSE_CHARS = config.maxResponseChars || 200000;

const { operations, hidden } = loadOperations(config);
const searchOperations = createOperationSearch(operations);

const operationList = Object.values(operations);
const readCount = operationList.filter((op) => op.access === "read").length;
const writeCount = operationList.length - readCount;

// -----------------------------------------
// Tool annotations
// They tell the client which tools only read, so it can ask
// for confirmation before a tool that changes MES data.
// -----------------------------------------
const LOCAL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};
const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};
const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
};

// -----------------------------------------
// Dynamic mode: 4 tools instead of one per operation
// -----------------------------------------
const SEARCH_TOOL = "mes_search_operations";
const DESCRIBE_TOOL = "mes_describe_operation";
const READ_TOOL = "mes_read";
const WRITE_TOOL = "mes_write";

const TOOL_FOR_ACCESS = { read: READ_TOOL, write: WRITE_TOOL };

function withTitle(tool, title, annotations) {
  return { ...tool, title, annotations: { title, ...annotations } };
}

const operationArgsSchema = (example) => ({
  type: "object",
  properties: {
    name: { type: "string", description: `Operation name, e.g. ${example}.` },
    arguments: {
      type: "object",
      description:
        `Arguments for the operation, as ${DESCRIBE_TOOL} gives them. ` +
        "Query and header parameters go at the top level, the request body under \"body\"."
    }
  },
  required: ["name"]
});

const dynamicTools = [
  withTitle(
    {
      name: SEARCH_TOOL,
      description:
        `Search the ${operationList.length} AVEVA MES API operations by keyword, in English or Portuguese. ` +
        "Returns each operation's name, method, path, summary and the tool that runs it: " +
        `${READ_TOOL} for the ${readCount} that only read, ${WRITE_TOOL} for the ${writeCount} that change data. ` +
        `Use ${DESCRIBE_TOOL} to see an operation's parameters.`,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Keywords, e.g. 'work order', 'start job', 'downtime', 'lote'. Empty lists everything."
          },
          method: {
            type: "string",
            description: "Optional HTTP method filter: GET, POST, PUT or DELETE."
          },
          access: {
            type: "string",
            enum: ["read", "write"],
            description: "Optional: only operations that read, or only those that change data."
          },
          limit: {
            type: "integer",
            description: "Maximum results. Default 25."
          }
        }
      }
    },
    "Search MES operations",
    LOCAL_ANNOTATIONS
  ),
  withTitle(
    {
      name: DESCRIBE_TOOL,
      description:
        "Get the full input schema (query, header and body parameters) of one MES operation, " +
        "and the tool that runs it.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Operation name, e.g. V3_WO_Get." }
        },
        required: ["name"]
      }
    },
    "Describe MES operation",
    LOCAL_ANNOTATIONS
  )
];

if (readCount) {
  dynamicTools.push(
    withTitle(
      {
        name: READ_TOOL,
        description:
          "Run one MES operation that only reads data (a GET). " +
          `Changes nothing in the MES. Check its parameters with ${DESCRIBE_TOOL} first.`,
        inputSchema: operationArgsSchema("V3_WO_Get")
      },
      "Read from MES",
      READ_ANNOTATIONS
    )
  );
}

if (writeCount) {
  dynamicTools.push(
    withTitle(
      {
        name: WRITE_TOOL,
        description:
          "Run one MES operation that changes data: add, update, delete, start or end jobs, " +
          `release work orders, move inventory and so on (POST, PUT or DELETE). ` +
          `Check its parameters with ${DESCRIBE_TOOL} first.`,
        inputSchema: operationArgsSchema("V3_Jobs_Start")
      },
      "Write to MES",
      WRITE_ANNOTATIONS
    )
  );
}

function getOperation(name) {
  if (typeof name !== "string" || !name) {
    throw new Error("Give the operation name.");
  }
  if (name in operations) return operations[name];
  if (name in hidden) {
    throw new Error(`Operation ${name} is disabled: ${hidden[name]}.`);
  }
  throw new Error(`Operation not found: ${name}. Use ${SEARCH_TOOL} to find it.`);
}

function summarize(operation) {
  return {
    name: operation.name,
    method: operation.method,
    path: operation.path,
    summary: operation.description,
    tool: TOOL_FOR_ACCESS[operation.access]
  };
}

function search(args) {
  const { total, matches } = searchOperations(args);
  return { total, operations: matches.map(summarize) };
}

function describe({ name } = {}) {
  const operation = getOperation(name);
  return { ...summarize(operation), inputSchema: operation.inputSchema };
}

// Some clients send nested arguments as a JSON string
function parseArguments(value) {
  if (typeof value !== "string") return value || {};
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("arguments must be an object.");
  }
}

function run(access, args = {}) {
  const operation = getOperation(args.name);

  if (operation.access !== access) {
    let verb = "changes data";
    if (operation.access === "read") verb = "only reads data";
    else if (operation.method === "GET") verb = "runs a stored procedure, which can change data";

    throw new Error(
      `${operation.name} ${verb} (${operation.method}): run it with ${TOOL_FOR_ACCESS[operation.access]}.`
    );
  }

  return executeSwaggerTool(operation, parseArguments(args.arguments));
}

async function callTool(name, args = {}) {
  if (TOOL_MODE === "dynamic") {
    if (name === SEARCH_TOOL) return search(args);
    if (name === DESCRIBE_TOOL) return describe(args);
    if (name === READ_TOOL && readCount) return run("read", args);
    if (name === WRITE_TOOL && writeCount) return run("write", args);
    throw new Error(`Tool not found: ${name}`);
  }

  // Full mode: every operation is its own tool
  if (typeof name !== "string" || !(name in operations)) {
    throw new Error(`Tool not found: ${name}`);
  }
  return executeSwaggerTool(operations[name], args);
}

// -----------------------------------------
// tools/list payload, serialized once and reused
// -----------------------------------------
let toolsListJson = null;

function getToolsListJson() {
  if (!toolsListJson) {
    const list =
      TOOL_MODE === "dynamic"
        ? dynamicTools
        : operationList.map((operation) => ({
            name: operation.name,
            description: operation.description,
            inputSchema: operation.inputSchema,
            annotations:
              operation.access === "read" ? READ_ANNOTATIONS : WRITE_ANNOTATIONS
          }));

    toolsListJson = JSON.stringify({ tools: list });
  }
  return toolsListJson;
}

// -----------------------------------------
// Tool result helpers
// -----------------------------------------
function toText(data) {
  const text = typeof data === "string" ? data : JSON.stringify(data) ?? "";

  if (text.length <= MAX_RESPONSE_CHARS) return text;

  return (
    text.slice(0, MAX_RESPONSE_CHARS) +
    `\n[Truncated: response has ${text.length} characters, limit is ${MAX_RESPONSE_CHARS}. ` +
    "Narrow the filters or set max_rows.]"
  );
}

// Give the model the reason the MES returned, not only the HTTP status
function errorText(err) {
  const status = err.response?.status;
  const detail = err.response?.data;

  let text = status ? `MES returned HTTP ${status}: ${err.message}` : err.message;
  if (detail) text += `\n${toText(detail)}`;
  return text;
}

// -----------------------------------------
// MCP STDIO SERVER
// -----------------------------------------
// Newest first. Tool annotations need 2025-03-26 or later;
// older clients simply ignore them.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function sendRaw(id, key, json) {
  process.stdout.write(
    `{"jsonrpc":"2.0","id":${JSON.stringify(id ?? null)},"${key}":${json}}\n`
  );
}

function sendResult(id, result) {
  sendRaw(id, "result", JSON.stringify(result));
}

function sendError(id, code, message) {
  sendRaw(id, "error", JSON.stringify({ code, message }));
}

const rl = readline.createInterface({
  input: process.stdin,
  terminal: false
});

rl.on("line", async (line) => {
  let req;

  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  if (!req || typeof req !== "object") return;

  const { id, method, params } = req;
  // Notifications carry no id and never get a response
  const isRequest = id !== undefined && id !== null;

  try {
    // MCP Initialize
    if (method === "initialize") {
      const requested = params?.protocolVersion;

      sendResult(id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: "mes-swagger-server",
          version: "1.2.0"
        }
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    // List Tools
    if (method === "tools/list") {
      sendRaw(id, "result", getToolsListJson());
      return;
    }

    // Execute Tool
    if (method === "tools/call") {
      const { name, arguments: args } = params || {};

      try {
        const result = await callTool(name, args || {});

        sendResult(id, {
          content: [{ type: "text", text: toText(result) }]
        });
      } catch (err) {
        // Reported as a tool result so the model can read it and react
        sendResult(id, {
          content: [{ type: "text", text: errorText(err) }],
          isError: true
        });
      }
      return;
    }

    // Unknown request: answer right away instead of leaving the client waiting
    if (isRequest) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (isRequest) {
      sendError(id, -32603, err.message);
    }
  }
});

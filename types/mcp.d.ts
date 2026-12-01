// Contract: the brighttest-mcp/v1 tool definitions (lib/mcp/tools.js and the state and perf tool files).

/** The JSON Schema subset the tools use and `validate` understands. */
export interface ToolSchema {
  type?: string;
  properties?: Record<string, ToolSchema>;
  required?: string[];
  additionalProperties?: boolean | ToolSchema;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  minProperties?: number;
  items?: ToolSchema;
  enum?: unknown[];
  description?: string;
  [key: string]: unknown;
}

export interface ToolDef {
  name: string;
  description?: string;
  inputSchema: ToolSchema;
  /** true: the tool takes the device lease (it queues behind earlier device calls of the session). */
  lease?: boolean;
  /** The run budget in ms, from the limits in force. Absent: limits.toolTimeoutMs. */
  timeoutMs?: (limits: Record<string, number>) => number;
  /** A plain function: ctx is the session coordinator, call carries the abort signal. */
  handler?: (ctx: any, args: any, call: any) => unknown;
  [key: string]: unknown;
}

/** Errors thrown by tool handlers carry a typed `code` that becomes the tool result error code. */
export interface ToolError extends Error {
  code: string;
}

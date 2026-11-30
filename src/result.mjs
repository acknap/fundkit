// MCP tool results: one JSON text block; a body with an `error` code is an error result.

export function jsonResult(body) {
  return {
    content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
    ...(body && typeof body.error === 'string' ? { isError: true } : {}),
  };
}

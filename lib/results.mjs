export function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

export function fail(message, extra = {}) {
  const data = { error: message, ...extra };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

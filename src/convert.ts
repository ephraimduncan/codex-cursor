// Translates OpenAI Chat Completions request bodies (messages/tools) into the
// Responses API shape (input/tools) that the Codex backend expects.
//
// Some Cursor builds still send `messages` on /v1/chat/completions instead of
// the Responses-API `input` array.

type JsonObject = Record<string, unknown>;

function normalizeContentPart(item: JsonObject, role?: string): JsonObject {
  if (item.type === "text") {
    const textType = role === "assistant" ? "output_text" : "input_text";
    return { type: textType, text: item.text };
  }

  if (item.type === "image_url") {
    const imageUrl = item.image_url;
    const url =
      typeof imageUrl === "string"
        ? imageUrl
        : typeof imageUrl === "object" && imageUrl
          ? (imageUrl as JsonObject).url
          : undefined;

    const normalized: JsonObject = {
      type: "input_image",
      image_url: url,
    };

    const detail =
      typeof imageUrl === "object" && imageUrl
        ? (imageUrl as JsonObject).detail
        : item.detail;
    if (detail != null) normalized.detail = detail;

    return normalized;
  }

  return item;
}

function normalizeContent(content: unknown, role?: string): unknown {
  if (typeof content === "string" || content == null) return content ?? "";
  if (!Array.isArray(content)) return content;

  return content.map((part) => {
    if (typeof part !== "object" || !part) return part;
    return normalizeContentPart(part as JsonObject, role);
  });
}

function convertToolDefinition(tool: JsonObject): JsonObject {
  if (tool.type !== "function" || !tool.function) return tool;

  const fn = tool.function as JsonObject;
  return {
    type: "function",
    name: fn.name,
    description: fn.description,
    parameters: fn.parameters,
    ...(fn.strict != null ? { strict: fn.strict } : {}),
  };
}

function chatMessageToInputItems(msg: JsonObject): JsonObject[] {
  const role = msg.role as string | undefined;

  if (role === "developer") {
    return [{ role: "developer", content: normalizeContent(msg.content, "user") }];
  }

  if (role === "tool") {
    return [
      {
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output:
          typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? ""),
      },
    ];
  }

  if (role === "assistant" && Array.isArray(msg.tool_calls)) {
    const items: JsonObject[] = [];
    if (msg.content) {
      items.push({ role: "assistant", content: normalizeContent(msg.content, "assistant") });
    }
    for (const toolCall of msg.tool_calls as JsonObject[]) {
      const fn = toolCall.function as JsonObject | undefined;
      items.push({
        type: "function_call",
        name: fn?.name,
        arguments: fn?.arguments ?? "",
        call_id: toolCall.id,
      });
    }
    return items;
  }

  return [{ role, content: normalizeContent(msg.content, role) }];
}

export function convertChatCompletionsBody(body: JsonObject): void {
  if (!Array.isArray(body.messages) || Array.isArray(body.input)) return;

  const input: JsonObject[] = [];
  for (const message of body.messages as JsonObject[]) {
    input.push(...chatMessageToInputItems(message));
  }
  body.input = input;
  delete body.messages;

  if (body.max_tokens != null && body.max_output_tokens == null) {
    body.max_output_tokens = body.max_tokens;
  }

  if (Array.isArray(body.tools)) {
    body.tools = (body.tools as JsonObject[]).map(convertToolDefinition);
  }

  if (typeof body.tool_choice === "object" && body.tool_choice) {
    const choice = body.tool_choice as JsonObject;
    if (choice.type === "function" && choice.function) {
      const fn = choice.function as JsonObject;
      body.tool_choice = { type: "function", name: fn.name };
    }
  }

  // Cursor sends a stable `user` id per conversation; use it for prompt caching.
  if (typeof body.user === "string" && typeof body.prompt_cache_key !== "string") {
    body.prompt_cache_key = body.user;
  }
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface LlmToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface LlmChatOptions {
  maxTokens?: number;
  tools?: LlmToolDefinition[];
}

export interface LlmChatResult {
  text: string;
  toolCalls: LlmToolCall[];
  tokensIn: number;
  tokensOut: number;
}

export interface LlmClient {
  readonly configured: boolean;
  chat(messages: LlmMessage[], opts?: LlmChatOptions): Promise<LlmChatResult>;
}

export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  providerKind?: string;
  disableThinking?: boolean;
}

function chatUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(base)) return base;
  return `${base}/chat/completions`;
}

function toProviderMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => ({
    role: message.role,
    content: message.content ?? (message.tool_calls?.length ? null : ""),
    ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
    ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.name ? { name: message.name } : {}),
  }));
}

export class OpenAiCompatibleClient implements LlmClient {
  constructor(private readonly options: OpenAiCompatibleOptions) {}

  get configured(): boolean {
    return Boolean(this.options.apiKey && this.options.model && this.options.baseUrl);
  }

  async chat(messages: LlmMessage[], opts: LlmChatOptions = {}): Promise<LlmChatResult> {
    if (!this.configured) throw new Error("llm_not_configured");
    const timeoutMs = this.options.timeoutMs ?? 120_000;
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: toProviderMessages(messages),
      stream: false,
      temperature: 0.2,
      ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: "auto" } : {}),
    };
    if ((this.options.providerKind ?? "deepseek") === "deepseek" && this.options.disableThinking !== false) {
      body.thinking = { type: "disabled" };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(chatUrl(this.options.baseUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.options.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) throw new Error("llm_timeout");
      throw new Error(`llm_network_error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) throw new Error(`llm_http_${res.status}`);
    const data = (await res.json()) as Record<string, unknown>;
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    const message = (first?.message as Record<string, unknown> | undefined) ?? {};
    const text = typeof message.content === "string" ? message.content : "";
    const toolCalls: LlmToolCall[] = [];
    if (Array.isArray(message.tool_calls)) {
      for (const raw of message.tool_calls) {
        if (!raw || typeof raw !== "object") continue;
        const rec = raw as Record<string, unknown>;
        const fn = rec.function as Record<string, unknown> | undefined;
        toolCalls.push({
          id: typeof rec.id === "string" && rec.id ? rec.id : `call_${toolCalls.length}`,
          name: typeof fn?.name === "string" ? fn.name : "",
          arguments: typeof fn?.arguments === "string" ? fn.arguments : "{}",
        });
      }
    }
    const usage = (data.usage as Record<string, unknown> | undefined) ?? {};
    const tokensIn = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
    const tokensOut = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
    return { text, toolCalls, tokensIn, tokensOut };
  }

  async complete(system: string, user: string, maxTokens?: number): Promise<{ text: string; tokens: number }> {
    const result = await this.chat(
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      { maxTokens },
    );
    return { text: result.text, tokens: result.tokensIn + result.tokensOut };
  }
}

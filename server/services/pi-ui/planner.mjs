import { Agent } from '@earendil-works/pi-agent-core';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const identity = { name: 'filmgallery-ui-planner', version: '1.0.0' };
const toolName = 'propose_ui_action';
const systemPrompt = '你为 FilmGallery 规划一步界面操作。根据用户指令和当前状态，只选择明确符合当前意图、尚未完成的可用动作。仅调用一次 propose_ui_action。目标已完成、意图不明确或没有合适动作时，提出 null。';

export async function plan({ provider, frame, signal }) {
  signal.throwIfAborted();
  const offered = new Set(frame.actions.map(action => action.id));
  const schema = z.strictObject({ action: z.enum([...offered]).nullable() });
  const server = new McpServer(identity);
  const client = new Client(identity);
  let intent;
  server.registerTool(toolName, {
    description: '提出一个当前界面可执行的动作编号，或者 null。执行由客户端决定。',
    inputSchema: schema, outputSchema: schema,
  }, args => {
    signal.throwIfAborted();
    return { structuredContent: { action: args.action }, content: [{ type: 'text', text: '已收到提案。' }] };
  });

  const [serverWire, clientWire] = InMemoryTransport.createLinkedPair();
  let agent;
  const abort = () => agent?.abort();
  try {
    await server.connect(serverWire);
    await client.connect(clientWire);
    const { tools: [tool] } = await client.listTools();
    const model = {
      id: provider.model, name: provider.model, baseUrl: provider.baseUrl,
      api: 'openai-completions', provider: 'filmgallery-ui', reasoning: false, input: ['text'],
      contextWindow: 16384, maxTokens: provider.maxTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    let requested = false;
    let reportedTokens;
    let unexpectedChoice = false;
    agent = new Agent({
      initialState: {
        model, systemPrompt, tools: [{
          name: tool.name, label: tool.name, description: tool.description, parameters: tool.inputSchema,
          async execute(_toolCallId, args, stepSignal) {
            const result = await client.callTool({ name: toolName, arguments: args }, undefined, { signal: stepSignal });
            if (!result.isError) intent = schema.parse(result.structuredContent);
            return { content: result.content, details: {}, isError: !!result.isError, terminate: true };
          },
        }],
      },
      streamFn(model, context, options) {
        if (requested) throw new Error('UI planner call limit');
        requested = true;
        return streamSimple(model, context, {
          ...options, apiKey: provider.apiKey, maxTokens: provider.maxTokens, maxRetries: 0,
          timeoutMs: 30_000, cacheRetention: 'none', env: {}, toolChoice: 'required',
          onProviderStreamEvent(chunk) {
            const total = chunk?.usage?.total_tokens ?? chunk?.choices?.[0]?.usage?.total_tokens;
            if (Number.isSafeInteger(total) && total > 0) reportedTokens = total;
            if (chunk?.choices?.some(choice => choice.index !== 0)) unexpectedChoice = true;
          },
          // The upstream OpenAI client can inherit arbitrary OPENAI_CUSTOM_HEADERS.
          // Only the scoped FilmGallery credential may reach this endpoint.
          fetch(url, init) {
            if (new URL(url).origin !== new URL(provider.baseUrl).origin) throw new Error('Unexpected provider origin');
            return fetch(url, {
              ...init, redirect: 'error', headers: {
                Authorization: 'Bearer ' + provider.apiKey,
                'Content-Type': 'application/json', Accept: 'text/event-stream',
              },
            });
          },
        });
      },
      toolExecution: 'sequential',
      beforeToolCall({ assistantMessage, toolCall }) {
        const calls = assistantMessage.content.filter(part => part.type === 'toolCall');
        if (unexpectedChoice || assistantMessage.rawStopReason !== 'tool_calls' || calls.length !== 1 ||
            toolCall.name !== toolName || toolCall.argumentsError || !schema.safeParse(toolCall.arguments).success) {
          return { block: true, terminate: true, reason: '无效的界面动作提案。' };
        }
      },
      finishTurn: () => ({ action: 'end' }),
    });
    signal.addEventListener('abort', abort, { once: true });
    signal.throwIfAborted();
    await agent.prompt(JSON.stringify(frame));
    const answer = agent.state.messages.findLast(message => message.role === 'assistant');
    return {
      tokens: reportedTokens ?? answer?.usage?.totalTokens,
      failed: signal.aborted || !answer || ['error', 'aborted'].includes(answer.stopReason),
      intent,
    };
  } finally {
    signal.removeEventListener('abort', abort);
    await Promise.allSettled([client.close(), server.close()]);
  }
}

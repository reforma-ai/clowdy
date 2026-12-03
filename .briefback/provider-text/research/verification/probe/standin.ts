// Stand-in model server. usage: bun standin.ts <port> <logfile> [replyText]
// Logs every request (method, url, header names, body) as JSON lines and answers with a fixed text.
// Speaks Gemini (generateContent, streamGenerateContent), OpenAI chat completions and responses, and /models lists.
import { appendFileSync } from 'node:fs';

const [portArg, logFile, replyArg] = process.argv.slice(2);
const reply = replyArg ?? 'STANDIN-OK';
const REDACT = /^(authorization|x-goog-api-key|x-api-key|cookie)$/i;

const log = (entry: unknown) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`);

const server = Bun.serve({
    port: Number(portArg),
    hostname: '127.0.0.1',
    async fetch(req) {
        const url = new URL(req.url);
        const text = await req.text();
        let body: unknown = text;

        try {
            body = JSON.parse(text);
        } catch {
            // keep text
        }

        const headers: Record<string, string> = {};
        req.headers.forEach((value, name) => {
            headers[name] = REDACT.test(name) ? '<redacted>' : value;
        });
        log({ at: new Date().toISOString(), method: req.method, path: url.pathname + url.search, headers, body });

        const path = url.pathname;
        const json = (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
        const sse = (chunks: unknown[], done = true) =>
            new Response(
                chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : ''),
                { headers: { 'content-type': 'text/event-stream' } }
            );

        // Gemini
        if (/:(stream)?[gG]enerateContent$/.test(path) || /:streamGenerateContent$/.test(path)) {
            const chunk = {
                candidates: [{ content: { role: 'model', parts: [{ text: reply }] }, finishReason: 'STOP', index: 0 }],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
                modelVersion: 'stand-in',
            };
            if (path.endsWith(':streamGenerateContent')) {
                return url.searchParams.get('alt') === 'sse' ? sse([chunk], false) : json([chunk]);
            }
            return json(chunk);
        }
        if (/:countTokens$/.test(path)) return json({ totalTokens: 10 });
        if (/\/v1(beta)?\/models\/[^/:]+$/.test(path)) {
            return json({ name: path.split('/v1beta/')[1] ?? 'models/stand-in', inputTokenLimit: 1000000, outputTokenLimit: 8192, supportedGenerationMethods: ['generateContent'] });
        }

        // OpenAI
        if (path.endsWith('/chat/completions')) {
            const stream = (body as { stream?: boolean })?.stream === true;
            const model = (body as { model?: string })?.model ?? 'stand-in';
            if (stream) {
                return sse([
                    { id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] },
                    { id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
                ]);
            }
            return json({ id: 'c1', object: 'chat.completion', created: 1, model, choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
        }
        if (path.endsWith('/responses')) {
            const model = (body as { model?: string })?.model ?? 'stand-in';
            const out = { id: 'r1', object: 'response', created_at: 1, status: 'completed', model, output: [{ id: 'm1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: reply, annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } };
            if ((body as { stream?: boolean })?.stream === true) {
                return new Response(
                    [
                        ['response.created', { type: 'response.created', response: { ...out, status: 'in_progress', output: [] } }],
                        ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', status: 'in_progress', role: 'assistant', content: [] } }],
                        ['response.content_part.added', { type: 'response.content_part.added', item_id: 'm1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }],
                        ['response.output_text.delta', { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: reply }],
                        ['response.output_text.done', { type: 'response.output_text.done', item_id: 'm1', output_index: 0, content_index: 0, text: reply }],
                        ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: out.output[0] }],
                        ['response.completed', { type: 'response.completed', response: out }],
                    ]
                        .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
                        .join(''),
                    { headers: { 'content-type': 'text/event-stream' } }
                );
            }
            return json(out);
        }
        if (path.endsWith('/models')) {
            return json({ object: 'list', data: [{ id: 'stand-in', object: 'model', created: 1, owned_by: 'local', context_length: 128000 }] });
        }
        return json({ error: { message: `stand-in: no route for ${req.method} ${path}`, code: 404 } }, 404);
    },
});

console.log(`stand-in listening on ${server.port}`);

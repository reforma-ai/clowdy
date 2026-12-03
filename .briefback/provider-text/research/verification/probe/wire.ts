// usage: bun wire.ts <logfile> [index=-1]  -> prints a summary of a logged request (Gemini or OpenAI style)
const [file, idxArg] = process.argv.slice(2);
const lines = (await Bun.file(file).text()).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const idx = idxArg === undefined ? lines.length - 1 : Number(idxArg) < 0 ? lines.length + Number(idxArg) : Number(idxArg);
console.log(`requests logged: ${lines.length}; showing #${idx}`);
const e = lines[idx];
if (!e) process.exit(0);
console.log(e.method, e.path);
const b = e.body;
if (typeof b !== 'object' || b === null) { console.log('body:', String(b).slice(0, 400)); process.exit(0); }
console.log('body keys:', Object.keys(b).join(','));
// Gemini
const sys = b.systemInstruction ?? b.system_instruction;
if (sys) {
    const t = (sys.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('');
    console.log(`system chars: ${t.length}`); console.log('system head:', JSON.stringify(t.slice(0, 500)));
}
if (b.tools) {
    const names = (b.tools as any[]).flatMap(t => (t.functionDeclarations ?? t.function_declarations ?? (t.function ? [t.function] : t.name ? [t] : []))).map((f: any) => f.name);
    console.log(`tools: ${names.length}`, names.join(','));
}
if (b.contents) console.log('contents:', b.contents.length, JSON.stringify(b.contents).slice(0, 700));
// OpenAI chat
if (b.messages) {
    for (const m of b.messages) {
        const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        console.log(`message ${m.role}: ${c.length} chars: ${JSON.stringify(c.slice(0, 300))}`);
    }
}
if (b.input) console.log('input:', JSON.stringify(b.input).slice(0, 600));
if (b.instructions) console.log(`instructions: ${String(b.instructions).length} chars`, JSON.stringify(String(b.instructions).slice(0, 400)));
if (b.model) console.log('model:', b.model);
if (b.tool_choice) console.log('tool_choice:', JSON.stringify(b.tool_choice));
if (b.generationConfig) console.log('generationConfig:', JSON.stringify(b.generationConfig));

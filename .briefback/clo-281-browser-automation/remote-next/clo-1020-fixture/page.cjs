const http = require('node:http');
exports.serve = async () => {
    const server = http.createServer((request, response) => {
        response.setHeader('Content-Type', 'text/html');
        response.end(request.url === '/frame'
            ? '<title>Child</title><button>Frame action</button>'
            : `<title>Shared observation fixture</title><body style="background:white">
                <h1>Shared page</h1><label>Name <input aria-label="Name"></label>
                <button onclick="document.querySelector('output').textContent='Saved '+document.querySelector('input').value">Save</button>
                <output>Waiting</output><input type="password" value="not-for-output">
                <iframe src="http://localhost:${server.address().port}/frame"></iframe></body>`);
    });
    await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
    return { server, url: `http://127.0.0.1:${server.address().port}/` };
};
exports.ref = (text, role, name) => {
    const match = text.match(new RegExp(`(?:^|\\n)[ \t+~\\-]*(\\d+) ${role}[^\\n]*"${name}"`));
    if (!match) throw new Error(`Missing ${role} ${name}: ${text}`);
    return Number(match[1]);
};

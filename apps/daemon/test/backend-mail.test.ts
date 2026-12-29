import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBackendMailer } from '../src/backend/mail';
import { escapeHtml, MAIL_LOGO_CID, renderLetterHtml } from '../src/backend/mailLetter';

import type { AddressInfo, Server } from 'node:net';

const cleanup: (() => unknown)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});

const ORIGIN = 'https://clowdy.example.test';

// Break: put a value into the HTML unescaped, or load a font, image or stylesheet from another server.
test('a letter escapes every value and loads nothing remote', () => {
    const hostile = `<script>alert("x")</script>&'`;
    const html = renderLetterHtml(
        {
            subject: hostile,
            headline: hostile,
            lead: `Changed to ${hostile}`,
            code: '012345',
            action: { title: hostile, url: `${ORIGIN}/login#reset="><img src=x>&a=1` },
            note: hostile,
        },
        ORIGIN
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain(escapeHtml(hostile));
    expect(html).toContain(`href="${ORIGIN}/login#reset=&quot;&gt;&lt;img src=x&gt;&amp;a=1"`);
    expect(html).toContain('>012345</p>');
    expect(html).toContain(`src="cid:${MAIL_LOGO_CID}"`);
    expect(html).toContain(`href="${ORIGIN}/login"`);
    expect(html).not.toMatch(/src="https?:|<link |@import|url\(|googleapis/);
    expect(html.toLowerCase()).not.toContain('reforma');
});

// Break: show an empty code block or button when the letter has none.
test('a letter shows only the parts it has', () => {
    const html = renderLetterHtml({ subject: 'S', headline: 'H', lead: 'L', note: '' }, ORIGIN);
    expect(html).not.toContain('letter-spacing:8px');
    expect(html).not.toContain('class="action"');
    expect(html).not.toContain('Or paste this link');
});

// Break: overflow narrow viewports with 9-character codes or leave detail rows unescaped.
test('a letter scales longer verification codes and escapes detail rows', () => {
    const html = renderLetterHtml(
        {
            subject: 'Remote',
            headline: 'Confirm remote access',
            lead: 'Enter code',
            code: 'ABCD-EFGH',
            details: [
                { label: 'Method', value: 'Password' },
                { label: 'Device', value: 'Chrome <test>' },
                { label: 'Empty', value: '   ' },
            ],
            note: 'Note',
        },
        ORIGIN
    );
    expect(html).toContain('font-size:24px;line-height:32px;font-weight:600;letter-spacing:4px');
    expect(html).toContain('>ABCD-EFGH</p>');
    expect(html).toContain('Chrome &lt;test&gt;');
    expect(html).not.toContain('>Empty<');
});

const temporary = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const letter = {
    to: 'ada@example.test',
    subject: 'Reset your Clowdy password',
    text: `Open this link:\n\n${ORIGIN}/reset-password#reset=abc\n`,
    html: renderLetterHtml(
        {
            subject: 'Reset your Clowdy password',
            headline: 'Reset your password',
            lead: 'Choose a new password',
            action: { title: 'Reset password', url: `${ORIGIN}/reset-password#reset=abc` },
            note: 'The link works once',
        },
        ORIGIN
    ),
};

// Break: drop the HTML from the development capture.
test('the development file mailer keeps the HTML beside the text', async () => {
    const directory = join(temporary('backend-mail-'), 'out');
    const mailer = createBackendMailer({
        from: 'dev@clowdy.localtest.me',
        development: true,
        transport: { kind: 'file', directory },
    });
    await mailer.send(letter);
    const [name] = readdirSync(directory);
    expect(JSON.parse(readFileSync(join(directory, name!), 'utf8'))).toEqual({
        from: 'dev@clowdy.localtest.me',
        ...letter,
    });
});

/** A minimal SMTP sink on loopback without TLS: it accepts every message and keeps its raw DATA. */
async function smtpSink(options?: { auth?: boolean }) {
    const messages: string[] = [];
    const authPayloads: string[] = [];
    const server: Server = createServer(socket => {
        let buffer = '';
        let data = false;
        let authenticated = !options?.auth;
        socket.write('220 sink ESMTP\r\n');
        socket.on('data', chunk => {
            buffer += chunk.toString('utf8');
            for (;;) {
                if (data) {
                    const end = buffer.indexOf('\r\n.\r\n');
                    if (end < 0) return;
                    messages.push(buffer.slice(0, end));
                    buffer = buffer.slice(end + 5);
                    data = false;
                    socket.write('250 queued\r\n');
                    continue;
                }
                const line = buffer.indexOf('\r\n');
                if (line < 0) return;
                const rawLine = buffer.slice(0, line);
                const command = rawLine.toUpperCase();
                buffer = buffer.slice(line + 2);
                if (command.startsWith('EHLO'))
                    socket.write(
                        options?.auth
                            ? '250-sink\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n'
                            : '250-sink\r\n250 8BITMIME\r\n'
                    );
                else if (command.startsWith('AUTH PLAIN ')) {
                    authPayloads.push(Buffer.from(rawLine.slice('AUTH PLAIN '.length), 'base64').toString('utf8'));
                    authenticated = true;
                    socket.write('235 2.7.0 Authentication successful\r\n');
                } else if (command.startsWith('MAIL FROM') && !authenticated) {
                    socket.write('530 5.7.0 Authentication required\r\n');
                } else if (command === 'DATA') {
                    data = true;
                    socket.write('354 go on\r\n');
                } else if (command === 'QUIT') socket.end('221 bye\r\n');
                else socket.write('250 ok\r\n');
            }
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => server.close());
    return { port: (server.address() as AddressInfo).port, messages, authPayloads };
}

// Break: send HTML without the plain-text alternative, leave the icon out, or attach it to plain-text mail.
test('SMTP delivers plain text with the HTML letter and its inline icon', async () => {
    const sink = await smtpSink();
    const mailer = createBackendMailer({
        from: 'Clowdy <dev@clowdy.localtest.me>',
        development: true,
        transport: { kind: 'smtp', host: '127.0.0.1', port: sink.port, tls: 'none' },
    });
    await mailer.send(letter);
    await mailer.send({ to: letter.to, subject: 'Plain', text: 'Only text' });
    expect(sink.messages).toHaveLength(2);
    const [rich, plain] = sink.messages as [string, string];
    expect(rich).toMatch(/Content-Type: multipart\/alternative/);
    expect(rich).toMatch(/Content-Type: multipart\/related/);
    expect(rich).toMatch(/Content-Type: text\/plain/);
    expect(rich).toMatch(/Content-Type: text\/html/);
    expect(rich).toMatch(/Content-Type: image\/png/);
    expect(rich).toContain(`Content-ID: <${MAIL_LOGO_CID}>`);
    expect(rich).toContain('Content-Disposition: inline');
    // The plain part comes first, so a client that cannot show HTML still has the whole message.
    expect(rich.indexOf('text/plain')).toBeLessThan(rich.indexOf('text/html'));
    expect(rich).toContain('reset-password#reset=abc');
    expect(plain).not.toMatch(/text\/html|image\/png|multipart/);
    expect(plain).toContain('Only text');
});

// Break: forward `password` to nodemailer without mapping it to `pass`, causing AUTH PLAIN to fail.
test('SMTP passes configured user and password to nodemailer for verify and send', async () => {
    const sink = await smtpSink({ auth: true });
    const mailer = createBackendMailer({
        from: 'Clowdy <dev@clowdy.localtest.me>',
        development: true,
        transport: {
            kind: 'smtp',
            host: '127.0.0.1',
            port: sink.port,
            tls: 'none',
            auth: { user: 'resend', password: 're_test_password' },
        },
    });
    await mailer.verify!();
    await mailer.send({ to: letter.to, subject: 'Auth', text: 'Authenticated body' });
    expect(sink.authPayloads).toEqual(['\0resend\0re_test_password', '\0resend\0re_test_password']);
    expect(sink.messages).toHaveLength(1);
});

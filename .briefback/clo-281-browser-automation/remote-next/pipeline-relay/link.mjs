// CLO-1025 host delay link. Forwards TCP from 127.0.0.1:<listen> to 127.0.0.1:<target>, delaying every chunk by <delayMs>
// in each direction (order kept). Models one-way link latency only: no bandwidth cap, no loss. Writes byte log on SIGTERM.
import net from 'node:net';
import {writeFileSync} from 'node:fs';
const [listen, target, delayArg, logPath] = process.argv.slice(2);
const delay = Number(delayArg);
const log = [];
const server = net.createServer(client => {
    const upstream = net.connect(Number(target), '127.0.0.1');
    const pipe = (from, to, dir) => {
        from.on('data', chunk => {
            setTimeout(() => {
                if (to.destroyed) return;
                log.push([Date.now(), dir, chunk.length]);
                to.write(chunk);
            }, delay);
        });
        from.on('end', () => setTimeout(() => to.end(), delay));
        from.on('error', () => to.destroy());
        to.on('error', () => from.destroy());
    };
    pipe(client, upstream, 'up');
    pipe(upstream, client, 'down');
});
server.listen(Number(listen), '127.0.0.1', () => console.log(`link ${listen} -> ${target} delay ${delay} ms`));
const finish = () => {
    writeFileSync(logPath, JSON.stringify({delayMs: delay, listen: Number(listen), target: Number(target), log}));
    server.close();
    process.exit(0);
};
process.on('SIGTERM', finish);
process.on('SIGINT', finish);

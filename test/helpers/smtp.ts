// A scripted SMTP client for the tests of the SMTP listener

import net from 'node:net';
import tls from 'node:tls';

/** Sends SMTP commands one by one, each after the reply to the previous one. STARTTLS upgrades the connection */
export function smtpSession(port: number, commands: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        let socket: net.Socket = net.connect(port, '127.0.0.1');
        let transcript = '';
        let buffer = '';
        let last = '';
        const queue = commands.slice();
        const onData = (chunk: Buffer) => {
            buffer += chunk.toString();
            transcript += chunk.toString();
            // a complete reply ends with a line "ddd text"
            if (!/(^|\r\n)\d{3} [^\r\n]*\r\n$/.test(buffer)) {
                return;
            }
            buffer = '';
            if (last === 'STARTTLS') {
                socket.removeListener('data', onData);
                socket = tls.connect({ socket, rejectUnauthorized: false }, () => send());
                socket.on('data', onData);
                socket.on('error', reject);
                return;
            }
            send();
        };
        const send = () => {
            const next = queue.shift();
            if (next === undefined) {
                socket.end();
                resolve(transcript);
                return;
            }
            last = next;
            socket.write(next + '\r\n');
        };
        socket.on('data', onData);
        socket.on('error', reject);
        // a server that closes the connection (a 421 reply) ends the session early
        socket.on('close', () => resolve(transcript));
    });
}

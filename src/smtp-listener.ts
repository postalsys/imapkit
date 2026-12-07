import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import type { IMAPServer } from './types.js';
import type { OAuthProvider } from './oauth/provider.js';
import type { SmtpReply } from './smtp-script.js';

// The recipients a scripted reply refused in the transaction of a session, for its journal entry
const rejectedRecipients = new WeakMap<object, { address: string; code: number }[]>();

// A scripted reply as the error smtp-server sends; 421 also closes the connection
const replyError = (reply: SmtpReply) => Object.assign(new Error(reply.message), { responseCode: reply.code });

/**
 * Starts an SMTP server that appends every received message to the INBOX
 * of the given ImapKit IMAP server. On a server where every user is on one
 * mail store, any sender, recipient and password are accepted and the
 * message goes to that store. With several accounts, a client must log in
 * (AUTH PLAIN or LOGIN with the IMAP password) and the message goes to the
 * INBOX of the account it logged in to. With the OAuth provider, AUTH
 * XOAUTH2 is offered too and checks the access token like the IMAP login does.
 *
 * @param {Number} smtpPort - port to listen on for SMTP commands
 * @param {Object} imapServer - the ImapKit IMAP server
 * @param {Function} [callback] - function executed when SMTP server is listening, with the port
 * @param {String} [host] - address to listen on, all addresses if not set
 * @return {SMTPServer} the SMTP server instance, use `close()` to stop it
 */
export function startSMTPServer(smtpPort: number, imapServer: IMAPServer, callback?: ((port: number) => void) | null, host?: string): SMTPServer {
    const credentials = imapServer.getCredentials();

    const server = new SMTPServer({
        banner: 'ImapKit',
        key: credentials.key,
        cert: credentials.cert,
        authOptional: true,
        // with the OAuth provider, clients can also log in with its access tokens
        authMethods: imapServer.oauth ? ['PLAIN', 'LOGIN', 'XOAUTH2'] : ['PLAIN', 'LOGIN'],
        logger: false,
        onConnect(session, done) {
            const reply = imapServer.smtpScript.check('connect');
            done(reply ? replyError(reply) : undefined);
        },
        onAuth(auth, session, done) {
            const scripted = imapServer.smtpScript.check('auth', { user: auth.username });
            if (scripted) {
                return done(replyError(scripted));
            }
            // XOAUTH2 is only offered with the OAuth provider
            if (auth.method !== 'XOAUTH2') {
                if (imapServer.soleOwner() === false) {
                    // several accounts: the password decides which one the messages go to
                    const user = imapServer.getUser(auth.username);
                    if (!user || typeof user.password !== 'string' || auth.password !== user.password) {
                        return done(new Error('Invalid username or password'));
                    }
                }
                return done(null, { user: auth.username });
            }
            const result = imapServer.checkAccessToken(auth.accessToken || '', auth.username, 'smtp');
            if ('error' in result) {
                // the JSON error of Gmail's XOAUTH2, the client answers it and gets 535
                return done(null, { data: { status: '401', schemes: 'bearer', scope: (imapServer.oauth as OAuthProvider).mailScope } });
            }
            done(null, { user: result.user });
        },
        onMailFrom(address, session, done) {
            // RFC 4954 section 6: 530 when the server needs authentication before MAIL
            if (!session.user && imapServer.soleOwner() === false) {
                return done(Object.assign(new Error('Authentication required, log in with the IMAP user name and password'), { responseCode: 530 }));
            }
            const reply = imapServer.smtpScript.check('mail', { address: address.address, user: sessionUser(session) });
            done(reply ? replyError(reply) : undefined);
        },
        onRcptTo(address, session, done) {
            const reply = imapServer.smtpScript.check('rcpt', { address: address.address, user: sessionUser(session) });
            if (reply) {
                // kept for the journal entry of the message
                const refused = rejectedRecipients.get(session) || [];
                refused.push({ address: address.address, code: reply.code });
                rejectedRecipients.set(session, refused);
            }
            done(reply ? replyError(reply) : undefined);
        },
        onData(stream, session, done) {
            const chunks: Buffer[] = [];
            stream.on('data', (chunk: Buffer) => chunks.push(chunk));
            stream.on('error', done);
            stream.on('end', () => {
                const user = typeof session.user === 'string' ? session.user : '';
                // the store of the user that logged in, or the only store (any user name is fine there)
                const store = imapServer.getUser(user) ? imapServer.getStore(user) : imapServer.soleStore();
                if (!store) {
                    return done(new Error('No account for this message'));
                }
                // smtp-server has already removed the dot-stuffing (RFC 5321 section 4.5.2)
                const message = Buffer.concat(chunks);
                const reply = imapServer.smtpScript.check('data', { user: user || null });
                imapServer.journal?.recordSmtp({
                    user: user || null,
                    mailFrom: session.envelope.mailFrom ? session.envelope.mailFrom.address : null,
                    rcptTo: session.envelope.rcptTo.map(recipient => recipient.address),
                    message,
                    reply: reply ? reply.code : 250,
                    rejected: rejectedRecipients.get(session)
                });
                rejectedRecipients.delete(session);
                if (reply) {
                    // refused messages are not delivered
                    return done(replyError(reply));
                }
                imapServer.withStore(store, () => imapServer.appendMessage('INBOX', [], false, message.toString('binary')));
                done();
            });
        }
    });

    server.on('error', (err: Error) => {
        if (imapServer.options.debug) {
            console.error('SMTP server error: %s', err.message);
        }
    });

    const onListening = () => callback?.((server.server.address() as AddressInfo).port);
    if (host) {
        server.listen(smtpPort, host, onListening);
    } else {
        server.listen(smtpPort, onListening);
    }

    return server;
}

// The user an SMTP client logged in as, null without AUTH
function sessionUser(session: { user?: unknown }): string | null {
    return typeof session.user === 'string' ? session.user : null;
}

// The accounts of the playground server: plain data and helpers, no React and no classes, so test/playground.test.mts
// can load it with Node's type stripping

/** The users of the playground server, each with a mailbox tree of its own (a copy of the sample storage) */
export const USERS: Record<string, { password: string; xoauth2: { accessToken: string } }> = {
    testuser: { password: 'testpass', xoauth2: { accessToken: 'testtoken' } },
    alice: { password: 'alicepass', xoauth2: { accessToken: 'alicetoken' } }
};

/** The second account, for the login hints */
export const SECOND_USER = 'alice';

/**
 * The key of a message in the caches of the storage tab. The accounts are copies of one storage and have the same
 * UIDVALIDITY values, so the account is part of the key, or one account would show the messages of another
 *
 * @param account User whose mailboxes are shown
 * @param uidvalidity UIDVALIDITY of the mailbox
 * @param path Storage name of the mailbox
 * @param uid UID of the message
 * @return the key
 */
export function messageKey(account: string, uidvalidity: number, path: string, uid: number): string {
    return [account, uidvalidity, path, uid].join('/');
}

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
 * The LOGIN command of a user, for the hints of the terminal and the help
 *
 * @param user User name of USERS
 * @return the command, without a tag
 */
export function loginCommand(user: string): string {
    return 'LOGIN ' + user + ' ' + USERS[user].password;
}

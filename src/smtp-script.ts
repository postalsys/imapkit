/**
 * Scripted replies of the SMTP listener (README "Scripted SMTP replies", the `smtpScript` option): rules that make
 * the listener refuse a connection, a login, a sender, a recipient or a message with a chosen reply code, so a client
 * can be tested against greylisting (4xx), rejections (5xx), a server that closes the connection (421) and the like.
 * Without a rule that matches, the listener accepts as it always did.
 *
 * A rule is plain JSON, so it can come from the option, `server.smtpScript.add()` or `POST /v1/smtp/rules`:
 *
 *   { stage: 'rcpt', match: 'greylisted@', code: 451, message: 'Try again later', times: 1 }
 *
 * - `stage`: `connect`, `auth`, `mail` (MAIL FROM), `rcpt` (each RCPT TO) or `data` (after the message)
 * - `match`: for `mail` and `rcpt`, a part of the address, letter case ignored; every address without it
 * - `user`: the user the client logged in as, a name, a pattern with `*` and `?`, or a list; every client without it
 * - `code`: the reply code, 400 to 599. 421 also closes the connection
 * - `message`: the reply text, a default per code class without it
 * - `times`: how many times the rule applies, every time without it
 */

import { userPattern } from './users.js';

export const SMTP_STAGES = ['connect', 'auth', 'mail', 'rcpt', 'data'] as const;
export type SmtpStage = (typeof SMTP_STAGES)[number];

export interface SmtpRule {
    stage: SmtpStage;
    match?: string | undefined;
    user?: string | string[] | undefined;
    code: number;
    message?: string | undefined;
    times?: number | undefined;
}

export interface SmtpRuleHandle {
    id: number;
    rule: SmtpRule;
    /** how many times the rule has applied; a rule with `times` stays listed once used up */
    hits: number;
    remove(): void;
    /** the compiled `user` patterns */
    users: RegExp | null;
}

export interface SmtpReply {
    code: number;
    message: string;
}

const RULE_KEYS = new Set(['stage', 'match', 'user', 'code', 'message', 'times']);

function checkRule(rule: unknown): SmtpRule {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
        throw new Error('An SMTP rule must be an object');
    }
    const candidate = rule as Record<string, unknown>;
    const unknown = Object.keys(candidate).filter(key => !RULE_KEYS.has(key));
    if (unknown.length) {
        throw new Error('Unknown SMTP rule field ' + unknown.join(', ') + ', expected ' + [...RULE_KEYS].join(', '));
    }
    if (!SMTP_STAGES.includes(candidate.stage as SmtpStage)) {
        throw new Error('"stage" must be one of ' + SMTP_STAGES.join(', '));
    }
    if (!Number.isInteger(candidate.code) || (candidate.code as number) < 400 || (candidate.code as number) > 599) {
        throw new Error('"code" must be a reply code from 400 to 599');
    }
    if (candidate.match !== undefined && (typeof candidate.match !== 'string' || !candidate.match)) {
        throw new Error('"match" must be a part of an address');
    }
    if (candidate.match !== undefined && candidate.stage !== 'mail' && candidate.stage !== 'rcpt') {
        throw new Error('"match" only applies to the mail and rcpt stages');
    }
    if (
        candidate.user !== undefined &&
        !(typeof candidate.user === 'string' || (Array.isArray(candidate.user) && candidate.user.every(entry => typeof entry === 'string')))
    ) {
        throw new Error('"user" must be a user name or pattern, or a list of them');
    }
    if (candidate.message !== undefined && (typeof candidate.message !== 'string' || /[\r\n]/.test(candidate.message))) {
        throw new Error('"message" must be one line of text');
    }
    if (candidate.times !== undefined && (!Number.isInteger(candidate.times) || (candidate.times as number) < 1)) {
        throw new Error('"times" must be a positive integer');
    }
    return candidate as unknown as SmtpRule;
}

// The reply text a rule without a message gets
function defaultMessage(code: number): string {
    if (code === 421) {
        return 'Service not available, closing transmission channel';
    }
    return code < 500 ? 'Requested action not taken, try again later' : 'Requested action not taken';
}

export class SmtpScript {
    rules: SmtpRuleHandle[];
    private nextId: number;

    constructor(rules?: SmtpRule | SmtpRule[]) {
        this.rules = [];
        this.nextId = 1;
        if (rules) {
            this.add(rules);
        }
    }

    /**
     * Adds a rule or a list of them; every rule is checked before any is added
     *
     * @return {Object|Array} the handle, or a list of them for a list
     */
    add(rules: SmtpRule | SmtpRule[]): SmtpRuleHandle | SmtpRuleHandle[] {
        const list = Array.isArray(rules) ? rules.map(checkRule) : [checkRule(rules)];
        const handles = list.map(rule => {
            const handle: SmtpRuleHandle = {
                id: this.nextId++,
                rule: { ...rule },
                hits: 0,
                users: rule.user === undefined ? null : userPattern(([] as string[]).concat(rule.user)),
                remove: () => {
                    this.rules = this.rules.filter(entry => entry !== handle);
                }
            };
            return handle;
        });
        this.rules.push(...handles);
        return Array.isArray(rules) ? handles : (handles[0] as SmtpRuleHandle);
    }

    /** Removes every rule */
    clear(): void {
        this.rules = [];
    }

    /**
     * The reply of the first rule that matches, which counts as a hit, or null to accept
     *
     * @param {String} stage connect, auth, mail, rcpt or data
     * @param {Object} context `{ address, user }`: the address of MAIL FROM or RCPT TO, the user logged in as
     */
    check(stage: SmtpStage, context: { address?: string | null | undefined; user?: string | null | undefined } = {}): SmtpReply | null {
        const address = (context.address || '').toLowerCase();
        for (const handle of this.rules) {
            const { rule } = handle;
            if (rule.stage !== stage || (rule.times !== undefined && handle.hits >= rule.times)) {
                continue;
            }
            if (rule.match !== undefined && !address.includes(rule.match.toLowerCase())) {
                continue;
            }
            if (handle.users && !(context.user && handle.users.test(context.user))) {
                continue;
            }
            handle.hits++;
            return { code: rule.code, message: rule.message || defaultMessage(rule.code) };
        }
        return null;
    }
}

/** A rule handle as JSON, for the REST API */
export function smtpRuleJson(handle: SmtpRuleHandle): Record<string, unknown> {
    return { id: handle.id, ...handle.rule, hits: handle.hits };
}

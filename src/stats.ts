/**
 * Counters for load tests: commands by result, bytes in and out, logins and command latency, for the whole server
 * (`server.stats`) and for each account (`store.stats`). `control.stats()` and `GET /v1/stats` report them. Counting
 * is a few additions per command and per chunk of traffic, so it is always on
 */

// upper bounds of the latency buckets in milliseconds, the last one takes everything slower
const BUCKETS = [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, Infinity];

/** Counters of the server or of one account */
interface StatsReport {
    connections: number;
    logins: number;
    commands: { total: number; OK: number; NO: number; BAD: number };
    bytes: { in: number; out: number };
    /** milliseconds from reading a command to sending its tagged response, the percentiles are bucket upper bounds */
    latency: { count: number; avg: number; max: number; p50: number; p95: number; p99: number };
}

class Stats {
    connections = 0;
    logins = 0;
    commands = { total: 0, OK: 0, NO: 0, BAD: 0 };
    bytes = { in: 0, out: 0 };
    latencyCount = 0;
    latencyTotal = 0;
    latencyMax = 0;
    buckets: number[] = new Array(BUCKETS.length).fill(0);

    /**
     * Counts a command that got its tagged response
     *
     * @param {String} status OK, NO or BAD
     * @param {Number|null} ms Milliseconds the command took, null for a command that never ran (a parse error)
     */
    command(status: string, ms: number | null): void {
        this.commands.total++;
        if (status === 'OK' || status === 'NO' || status === 'BAD') {
            this.commands[status]++;
        }
        if (ms === null) {
            return;
        }
        this.latencyCount++;
        this.latencyTotal += ms;
        if (ms > this.latencyMax) {
            this.latencyMax = ms;
        }
        let i = 0;
        while (ms > BUCKETS[i]) {
            i++;
        }
        this.buckets[i]++;
    }

    /**
     * The latency under which a share of the commands finished, as the upper bound of its bucket
     *
     * @param {Number} share 0.5 for the median
     * @return {Number} milliseconds, the highest measured latency for the last bucket
     */
    percentile(share: number): number {
        if (!this.latencyCount) {
            return 0;
        }
        const rank = Math.ceil(share * this.latencyCount);
        let seen = 0;
        for (let i = 0; i < BUCKETS.length; i++) {
            seen += this.buckets[i];
            if (seen >= rank) {
                return Math.min(BUCKETS[i], this.latencyMax);
            }
        }
        return this.latencyMax;
    }

    /**
     * Returns the counters as plain data
     *
     * @return {Object} report
     */
    report(): StatsReport {
        const round = (ms: number) => Math.round(ms * 1000) / 1000;
        return {
            connections: this.connections,
            logins: this.logins,
            commands: Object.assign({}, this.commands),
            bytes: Object.assign({}, this.bytes),
            latency: {
                count: this.latencyCount,
                avg: this.latencyCount ? round(this.latencyTotal / this.latencyCount) : 0,
                max: round(this.latencyMax),
                p50: round(this.percentile(0.5)),
                p95: round(this.percentile(0.95)),
                p99: round(this.percentile(0.99))
            }
        };
    }
}

export { Stats, BUCKETS };
export type { StatsReport };

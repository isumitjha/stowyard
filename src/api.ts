import type { Principal } from "./auth.ts";
import type { Args } from "./catalog.ts";
import type { Ctx } from "./core.ts";
import { ApiError, badRequest, notFound } from "./errors.ts";
import { BY_NAME, isChange, type Operation, type Param } from "./operations.ts";

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

function coerce(param: Param, value: unknown): string | number | boolean {
    if (param.type === "integer") {
        const n = typeof value === "string" && /^-?\d{1,15}$/.test(value) ? Number(value) : value;
        if (typeof n !== "number" || !Number.isSafeInteger(n)) {
            throw badRequest(`${param.name} must be a whole number`);
        }
        return n;
    }
    if (param.type === "boolean") {
        if (typeof value === "boolean") return value;
        if (["true", "1", "yes", "on"].includes(String(value))) return true;
        if (["false", "0", "no", "off"].includes(String(value))) return false;
        throw badRequest(`${param.name} must be true or false`);
    }
    if (typeof value !== "string") throw badRequest(`${param.name} must be text`);
    if (value.length > 50_000) throw badRequest(`${param.name} is too long`);
    if (param.enum && !param.enum.includes(value)) {
        throw badRequest(`${param.name} must be one of ${param.enum.join(", ")}`);
    }
    return value;
}

/** The arguments for `op`, checked against its parameters: types, required ones, no unknown ones. */
export function parseArgs(op: Operation, raw: Record<string, unknown>): Args {
    const known = new Map(op.params.map((p) => [p.name, p]));
    for (const key of Object.keys(raw)) {
        if (!known.has(key)) throw badRequest(`unknown parameter: ${key}`);
    }
    const args: Args = {};
    for (const param of op.params) {
        const value = raw[param.name];
        if (value === undefined || value === null || value === "") {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        args[param.name] = coerce(param, value);
    }
    return args;
}

/** Runs API operations for any caller: the HTTP API, the web pages and the local CLI. */
export class Api {
    readonly ctx: Ctx;

    constructor(ctx: Ctx) {
        this.ctx = ctx;
    }

    /**
     * Runs `name` as `who`. Changes happen in one transaction; with `dryRun` the transaction is
     * rolled back after every check has run, so the answer shows exactly what would happen.
     */
    async call(
        who: Principal,
        ip: string,
        name: string,
        raw: Record<string, unknown>,
        dryRun = false,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get(name);
            if (!op) throw notFound(`no operation ${name}`);
            const args = parseArgs(op, raw);
            if (isChange(op) && who.kind !== "operator") {
                this.ctx.limiter.take("write", who.kind === "token" ? `t${who.tokenId}` : ip);
            }
            const db = this.ctx.db;
            const result = !isChange(op)
                ? op.run(this.ctx, who, args)
                : dryRun
                  ? db.rollback(() => op.run(this.ctx, who, args))
                  : db.tx(() => op.run(this.ctx, who, args));
            if (!dryRun && result.after) await result.after();
            return { status: result.status ?? 200, data: result.data };
        } catch (err) {
            if (err instanceof ApiError) {
                return {
                    status: err.status,
                    data: { error: err.message },
                    ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
                };
            }
            throw err;
        }
    }
}

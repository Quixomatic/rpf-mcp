/** A refusal or failure from the instance (or from signing in to it). Messages never contain credentials. */
export class ForgeError extends Error {
    status: number;
    code: string;
    details: unknown;
    constructor(status: number, code: string, message: string, details?: unknown) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

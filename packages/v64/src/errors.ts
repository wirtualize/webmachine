/** Errors raised by the v64 backend. */

export class V64Error extends Error {
	constructor(message: string) {
		super(message);
		this.name = "V64Error";
	}
}

export class V64UnsupportedError extends V64Error {
	constructor(message: string) {
		super(message);
		this.name = "V64UnsupportedError";
	}
}

export class V64StateError extends V64Error {
	constructor(message: string) {
		super(message);
		this.name = "V64StateError";
	}
}

export class V64TimeoutError extends V64Error {
	readonly timeoutMs: number;

	constructor(message: string, timeoutMs: number) {
		super(message);
		this.name = "V64TimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

/** An artifact's bytes did not match their recorded digest, or could not be checked. */
export class V64IntegrityError extends V64Error {
	constructor(message: string) {
		super(message);
		this.name = "V64IntegrityError";
	}
}

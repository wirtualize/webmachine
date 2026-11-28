/**
 * Bounded console replay buffer.
 *
 * v64 delivers serial bytes one at a time. The machine appends them here so a
 * listener attached after boot still sees the transcript, while memory stays
 * bounded for a long-running guest.
 */
export class ReplayBuffer {
	readonly maxChars: number;
	private text = "";

	constructor(maxChars: number) {
		if (!Number.isSafeInteger(maxChars) || maxChars <= 0) {
			throw new RangeError("maxChars must be a positive integer");
		}
		this.maxChars = maxChars;
	}

	append(chunk: string): void {
		if (!chunk) return;
		this.text += chunk;
		if (this.text.length > this.maxChars) {
			this.text = this.text.slice(this.text.length - this.maxChars);
		}
	}

	toString(): string {
		return this.text;
	}

	get length(): number {
		return this.text.length;
	}

	clear(): void {
		this.text = "";
	}
}

/**
 * One lifecycle contract over WebMachine's execution backends.
 *
 * The adapters are deliberately thin: they normalize console/exec/stop and
 * expose the backend-specific capabilities and stats unchanged. They do not
 * pretend the backends are identical — Unkernel runs compiled-wasm Linux,
 * v64 runs a full-system x86-64 PC, and each reports its own limits.
 */

import {
	WebMachine,
	type MachineCapabilities,
	type MachineSpec,
} from "@wirtualize/webmachine";
import { V64Machine, type V64BootSpec, type V64Capabilities } from "@wirtualize/webmachine-v64";

export interface UnifiedExecResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
}

export interface UnifiedMachine {
	readonly backend: "unkernel" | "v64";
	readonly state: string;
	readonly capabilities: MachineCapabilities | V64Capabilities;
	/** Subscribe to console text. Returns an unsubscribe function. */
	onOutput(listener: (text: string) => void): () => void;
	write(data: string | Uint8Array): void;
	exec(file: string, args?: readonly string[], options?: Record<string, unknown>): Promise<UnifiedExecResult>;
	stats(): ReturnType<WebMachine["stats"]> | ReturnType<V64Machine["stats"]> | undefined;
	stop(): Promise<void>;
}

class UnkernelHandle implements UnifiedMachine {
	readonly backend = "unkernel" as const;
	constructor(readonly machine: WebMachine) {}

	get state(): string {
		return this.machine.state;
	}

	get capabilities(): MachineCapabilities {
		return this.machine.capabilities;
	}

	onOutput(listener: (text: string) => void): () => void {
		return this.machine.onOutput((text) => listener(text));
	}

	write(data: string | Uint8Array): void {
		this.machine.write(data);
	}

	async exec(file: string, args: readonly string[] = [], options: Record<string, unknown> = {}): Promise<UnifiedExecResult> {
		const result = await this.machine.exec(file, args, options as Parameters<WebMachine["exec"]>[2]);
		return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
	}

	stats() {
		return this.machine.stats();
	}

	async stop(): Promise<void> {
		await this.machine.shutdown().catch(() => this.machine.stop());
	}
}

class V64Handle implements UnifiedMachine {
	readonly backend = "v64" as const;
	constructor(readonly machine: V64Machine) {}

	get state(): string {
		return this.machine.state;
	}

	get capabilities(): V64Capabilities {
		return this.machine.capabilities;
	}

	onOutput(listener: (text: string) => void): () => void {
		return this.machine.onOutput(listener);
	}

	write(data: string | Uint8Array): void {
		this.machine.write(typeof data === "string" ? data : new TextDecoder().decode(data));
	}

	async exec(file: string, args: readonly string[] = [], options: Record<string, unknown> = {}): Promise<UnifiedExecResult> {
		const result = await this.machine.exec(file, [...args], options as { timeoutMs?: number });
		// The v64 serial shell has one stream; stderr is merged into stdout.
		return { stdout: result.stdout, stderr: "", exitCode: result.exitCode };
	}

	stats() {
		return this.machine.stats();
	}

	async stop(): Promise<void> {
		await this.machine.stop();
	}
}

export function fromUnkernel(machine: WebMachine): UnifiedMachine {
	return new UnkernelHandle(machine);
}

export function fromV64(machine: V64Machine): UnifiedMachine {
	return new V64Handle(machine);
}

export interface UnkernelBoot {
	backend?: "unkernel";
	spec?: MachineSpec;
}

export interface V64Boot {
	backend: "v64";
	spec?: V64BootSpec;
}

/** Boot either backend through one lifecycle contract. */
export async function bootMachine(
	options: UnkernelBoot | V64Boot = {},
): Promise<UnifiedMachine> {
	if (options.backend === "v64") {
		return fromV64(await V64Machine.boot((options as V64Boot).spec ?? {}));
	}
	if (options.backend !== undefined && options.backend !== "unkernel") {
		throw new Error(`unknown backend: ${String((options as { backend: string }).backend)}`);
	}
	return fromUnkernel(await WebMachine.boot((options as UnkernelBoot).spec ?? {}));
}

export { V64Machine, WebMachine };
export type { MachineCapabilities, MachineSpec, V64BootSpec, V64Capabilities };

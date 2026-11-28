/**
 * Minimal WebGPU typings for the subset this demo uses.
 *
 * TypeScript 5.9's `lib.dom` does not ship WebGPU types, and this project
 * avoids adding `@webgpu/types` just for the presenter. These declarations are
 * structural and deliberately narrow; they cover the calls in
 * `present-webgpu.ts` and nothing more.
 */

type GPUTextureFormat = "bgra8unorm" | "rgba8unorm" | string;

interface GPUAdapterInfo {
	readonly vendor?: string;
	readonly architecture?: string;
	readonly device?: string;
	readonly description?: string;
}

interface GPUDeviceLostInfo {
	readonly reason: string;
	readonly message: string;
}

interface GPUSupportedLimits {
	readonly maxTextureDimension2D: number;
}

interface GPUCompilationMessage {
	readonly type: "error" | "warning" | "info";
	readonly message: string;
}

interface GPUCompilationInfo {
	readonly messages: readonly GPUCompilationMessage[];
}

interface GPUTexture {
	createView(): GPUTextureView;
	destroy(): void;
}

interface GPUTextureView {}

interface GPUBuffer {
	mapAsync(mode: number): Promise<void>;
	getMappedRange(): ArrayBuffer;
	unmap(): void;
	destroy(): void;
}

interface GPUShaderModule {
	getCompilationInfo(): Promise<GPUCompilationInfo>;
}

interface GPURenderPipeline {}

interface GPUSampler {}

interface GPUBindGroup {}

interface GPUBindGroupLayout {}

interface GPUPipelineLayout {}

interface GPURenderPassEncoder {
	setPipeline(pipeline: GPURenderPipeline): void;
	setBindGroup(index: number, bindGroup: GPUBindGroup): void;
	draw(vertexCount: number): void;
	end(): void;
}

interface GPUCommandEncoder {
	beginRenderPass(descriptor: Record<string, unknown>): GPURenderPassEncoder;
	copyTextureToBuffer(
		source: Record<string, unknown>,
		destination: Record<string, unknown>,
		copySize: Record<string, unknown>,
	): void;
	finish(): unknown;
}

interface GPUQueue {
	writeTexture(
		destination: Record<string, unknown>,
		data: ArrayBufferView,
		dataLayout: Record<string, unknown>,
		size: Record<string, unknown>,
	): void;
	submit(commandBuffers: unknown[]): void;
}

interface GPUDevice {
	readonly lost: Promise<GPUDeviceLostInfo>;
	readonly limits: GPUSupportedLimits;
	readonly queue: GPUQueue;
	createShaderModule(descriptor: Record<string, unknown>): GPUShaderModule;
	createRenderPipelineAsync(descriptor: Record<string, unknown>): Promise<GPURenderPipeline>;
	createSampler(descriptor: Record<string, unknown>): GPUSampler;
	createTexture(descriptor: Record<string, unknown>): GPUTexture;
	createBindGroupLayout(descriptor: Record<string, unknown>): GPUBindGroupLayout;
	createPipelineLayout(descriptor: Record<string, unknown>): GPUPipelineLayout;
	createBindGroup(descriptor: Record<string, unknown>): GPUBindGroup;
	createCommandEncoder(descriptor?: Record<string, unknown>): GPUCommandEncoder;
	createBuffer(descriptor: Record<string, unknown>): GPUBuffer;
	destroy(): void;
}

interface GPUAdapter {
	readonly info?: GPUAdapterInfo;
	readonly isFallbackAdapter?: boolean;
	requestDevice(descriptor?: Record<string, unknown>): Promise<GPUDevice>;
}

interface GPUCanvasContext {
	configure(descriptor: Record<string, unknown>): void;
	unconfigure(): void;
	getCurrentTexture(): GPUTexture;
}

interface GPU {
	requestAdapter(options?: Record<string, unknown>): Promise<GPUAdapter | null>;
	getPreferredCanvasFormat(): GPUTextureFormat;
}

interface Navigator {
	readonly gpu?: GPU;
}

interface HTMLCanvasElement {
	getContext(contextId: "webgpu", options?: Record<string, unknown>): GPUCanvasContext | null;
}

declare const GPUTextureUsage: {
	readonly COPY_SRC: number;
	readonly COPY_DST: number;
	readonly TEXTURE_BINDING: number;
	readonly RENDER_ATTACHMENT: number;
};

declare const GPUBufferUsage: {
	readonly MAP_READ: number;
	readonly COPY_DST: number;
};

declare const GPUMapMode: {
	readonly READ: number;
};

declare const GPUShaderStage: {
	readonly FRAGMENT: number;
};

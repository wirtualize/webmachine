/**
 * Reads one run of snapshot chunks and hands their buffers to the page, which
 * then terminates this worker. See `SnapshotStore.load()` for why.
 */
import { DATABASE, readChunkRun, type ChunkRun } from "./snapshot-records";

self.onmessage = (event: MessageEvent<ChunkRun>) => {
	const request = indexedDB.open(DATABASE);
	const fail = (error: unknown): void => self.postMessage({ error: error instanceof Error ? error.message : String(error) });
	request.onerror = () => fail(request.error);
	request.onsuccess = () => {
		readChunkRun(request.result, event.data).then(
			(chunks) => self.postMessage({ chunks }, { transfer: chunks.flatMap((chunk) => (chunk ? [chunk.buffer] : [])) }),
			fail,
		);
	};
};
